package app.astranavi.station;

import android.graphics.Bitmap;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * Pure-Java zero-dependency ISO/IEC 18004 QR Code decoder (Versions 1–10, ECC Levels L &amp; M,
 * Byte/Numeric/Alphanumeric modes).
 *
 * <p>Pipeline:
 * <ol>
 *   <li>Local adaptive block binarization (with global Otsu fallback) over grayscale luma / Camera2
 *       {@code YUV_420_888} Y-plane or {@link Bitmap}.
 *   <li>{@code 1:1:3:1:1} finder pattern locator across horizontal &amp; vertical cross-checks.
 *   <li>Perspective homography / affine module grid sampler (with alignment pattern refinement for
 *       Versions 2–10).
 *   <li>BCH(15, 5) format information decode &amp; unmask (supporting both ISO/IEC 18004 standard
 *       order and Astra Desktop's {@code qrCode.ts} format bit order).
 *   <li>Full GF(256) ({@code 0x11D}) Reed-Solomon error correction (Euclidean algorithm + Chien
 *       search + Forney error evaluator) across interleaved blocks.
 * </ol>
 */
final class PureQrDecoder {
    private static final int MIN_VERSION = 1;
    private static final int MAX_VERSION = 10;

    private static final int ECC_L = 0; // format indicator 0b01
    private static final int ECC_M = 1; // format indicator 0b00

    private static final String ALPHANUMERIC_TABLE =
            "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

    private static final int[] GF_EXP = new int[512];
    private static final int[] GF_LOG = new int[256];
    private static final int[] FORMAT_LOOKUP_CODEWORDS = new int[32];

    static {
        int x = 1;
        for (int i = 0; i < 255; i++) {
            GF_EXP[i] = x;
            GF_LOG[x] = i;
            x <<= 1;
            if ((x & 0x100) != 0) x ^= 0x11D;
        }
        for (int i = 255; i < 512; i++) {
            GF_EXP[i] = GF_EXP[i - 255];
        }
        for (int data5 = 0; data5 < 32; data5++) {
            FORMAT_LOOKUP_CODEWORDS[data5] = bchFormat(data5);
        }
    }

    private static final class VersionSpec {
        final int version;
        final int eccLevel;
        final int totalCodewords;
        final int dataCodewords;
        final int eccPerBlock;
        final int g1Blocks;
        final int g1Data;
        final int g2Blocks;
        final int g2Data;
        final int[] alignCenters;

        VersionSpec(
                int version,
                int eccLevel,
                int totalCodewords,
                int dataCodewords,
                int eccPerBlock,
                int g1Blocks,
                int g1Data,
                int g2Blocks,
                int g2Data,
                int[] alignCenters) {
            this.version = version;
            this.eccLevel = eccLevel;
            this.totalCodewords = totalCodewords;
            this.dataCodewords = dataCodewords;
            this.eccPerBlock = eccPerBlock;
            this.g1Blocks = g1Blocks;
            this.g1Data = g1Data;
            this.g2Blocks = g2Blocks;
            this.g2Data = g2Data;
            this.alignCenters = alignCenters;
        }
    }

    // ISO/IEC 18004 Table 7 & Table 9 (Versions 1–10, ECC Levels L and M)
    private static final VersionSpec[] SPECS_L = {
        new VersionSpec(1, ECC_L, 26, 19, 7, 1, 19, 0, 0, new int[] {}),
        new VersionSpec(2, ECC_L, 44, 34, 10, 1, 34, 0, 0, new int[] {6, 18}),
        new VersionSpec(3, ECC_L, 70, 55, 15, 1, 55, 0, 0, new int[] {6, 22}),
        new VersionSpec(4, ECC_L, 100, 80, 20, 1, 80, 0, 0, new int[] {6, 26}),
        new VersionSpec(5, ECC_L, 134, 108, 26, 1, 108, 0, 0, new int[] {6, 30}),
        new VersionSpec(6, ECC_L, 172, 136, 18, 2, 68, 0, 0, new int[] {6, 34}),
        new VersionSpec(7, ECC_L, 196, 156, 20, 2, 78, 0, 0, new int[] {6, 22, 38}),
        new VersionSpec(8, ECC_L, 242, 194, 24, 2, 97, 0, 0, new int[] {6, 24, 42}),
        new VersionSpec(9, ECC_L, 292, 232, 30, 2, 116, 0, 0, new int[] {6, 26, 46}),
        new VersionSpec(10, ECC_L, 346, 274, 18, 2, 68, 2, 69, new int[] {6, 28, 50}),
    };

    private static final VersionSpec[] SPECS_M = {
        new VersionSpec(1, ECC_M, 26, 16, 10, 1, 16, 0, 0, new int[] {}),
        new VersionSpec(2, ECC_M, 44, 28, 16, 1, 28, 0, 0, new int[] {6, 18}),
        new VersionSpec(3, ECC_M, 70, 44, 26, 1, 44, 0, 0, new int[] {6, 22}),
        new VersionSpec(4, ECC_M, 100, 64, 18, 2, 32, 0, 0, new int[] {6, 26}),
        new VersionSpec(5, ECC_M, 134, 86, 24, 2, 43, 0, 0, new int[] {6, 30}),
        new VersionSpec(6, ECC_M, 172, 108, 16, 4, 27, 0, 0, new int[] {6, 34}),
        new VersionSpec(7, ECC_M, 196, 124, 18, 4, 31, 0, 0, new int[] {6, 22, 38}),
        new VersionSpec(8, ECC_M, 242, 154, 22, 2, 38, 2, 39, new int[] {6, 24, 42}),
        new VersionSpec(9, ECC_M, 292, 182, 22, 3, 36, 2, 37, new int[] {6, 26, 46}),
        new VersionSpec(10, ECC_M, 346, 216, 26, 4, 43, 1, 44, new int[] {6, 28, 50}),
    };

    private PureQrDecoder() {}

    /** Decodes a QR code directly from an Android {@link Bitmap}, or returns {@code null}. */
    static String decodeBitmap(Bitmap bitmap) {
        if (bitmap == null) return null;
        int w = bitmap.getWidth();
        int h = bitmap.getHeight();
        if (w < 21 || h < 21 || (long) w * h > 12_000_000L) return null;
        int[] pixels = new int[w * h];
        bitmap.getPixels(pixels, 0, w, 0, 0, w, h);
        byte[] luma = new byte[w * h];
        for (int i = 0; i < pixels.length; i++) {
            int argb = pixels[i];
            int r = (argb >> 16) & 0xFF;
            int g = (argb >> 8) & 0xFF;
            int b = argb & 0xFF;
            int y = (77 * r + 150 * g + 29 * b) >> 8;
            luma[i] = (byte) y;
        }
        return decodeLuma(luma, w, h, w);
    }

    /**
     * Decodes a QR code from a grayscale / {@code YUV_420_888} Y-plane buffer with arbitrary row
     * stride, or returns {@code null} when no valid Version 1–10 QR symbol is detected.
     */
    static String decodeLuma(byte[] yPlane, int width, int height, int rowStride) {
        if (yPlane == null || width < 21 || height < 21 || rowStride < width) return null;
        if (yPlane.length < (long) (height - 1) * rowStride + width) return null;

        // First attempt global Otsu threshold (fast & exact on crisp screens/renders)
        boolean[] otsuBits = binarizeOtsu(yPlane, width, height, rowStride);
        String decoded = decodeBinarized(otsuBits, width, height);
        if (decoded != null) return decoded;

        // Second attempt adaptive local block threshold (handles camera shadows & uneven lighting)
        boolean[] localBits = binarizeLocal(yPlane, width, height, rowStride);
        return decodeBinarized(localBits, width, height);
    }

    /** Directly decodes an already-sampled {@code N x N} boolean module matrix. */
    static String decodeModules(boolean[][] modules) {
        if (modules == null) return null;
        int n = modules.length;
        if (n < 21 || n > 57 || ((n - 17) % 4) != 0) return null;
        int version = (n - 17) / 4;
        if (version < MIN_VERSION || version > MAX_VERSION) return null;
        for (int r = 0; r < n; r++) {
            if (modules[r] == null || modules[r].length != n) return null;
        }
        List<FormatCandidate> candidates = extractFormatCandidates(modules);
        for (FormatCandidate cand : candidates) {
            VersionSpec spec = getSpec(version, cand.eccLevel);
            if (spec == null) continue;
            String text = decodeWithSpec(modules, spec, cand.mask);
            if (text != null) return text;
        }
        return null;
    }

    // ---------------------------------------------------------------- Binarization

    private static boolean[] binarizeOtsu(byte[] yPlane, int width, int height, int rowStride) {
        int[] hist = new int[256];
        int stepX = Math.max(1, width / 256);
        int stepY = Math.max(1, height / 256);
        int total = 0;
        for (int y = 0; y < height; y += stepY) {
            int rowOff = y * rowStride;
            for (int x = 0; x < width; x += stepX) {
                hist[yPlane[rowOff + x] & 0xFF]++;
                total++;
            }
        }
        long sum = 0;
        for (int i = 0; i < 256; i++) sum += (long) i * hist[i];
        long sumB = 0;
        int wB = 0;
        double maxVar = -1.0;
        int threshold = 128;
        for (int t = 0; t < 256; t++) {
            wB += hist[t];
            if (wB == 0) continue;
            int wF = total - wB;
            if (wF == 0) break;
            sumB += (long) t * hist[t];
            double mB = (double) sumB / wB;
            double mF = (double) (sum - sumB) / wF;
            double diff = mB - mF;
            double between = (double) wB * wF * diff * diff;
            if (between > maxVar) {
                maxVar = between;
                threshold = t;
            }
        }
        boolean[] dark = new boolean[width * height];
        for (int y = 0; y < height; y++) {
            int srcOff = y * rowStride;
            int dstOff = y * width;
            for (int x = 0; x < width; x++) {
                dark[dstOff + x] = (yPlane[srcOff + x] & 0xFF) <= threshold;
            }
        }
        return dark;
    }

    private static boolean[] binarizeLocal(byte[] yPlane, int width, int height, int rowStride) {
        int blockSize = 8;
        int blocksX = (width + blockSize - 1) / blockSize;
        int blocksY = (height + blockSize - 1) / blockSize;
        int[] blockMeans = new int[blocksX * blocksY];

        for (int by = 0; by < blocksY; by++) {
            int y0 = Math.min(by * blockSize, height - blockSize);
            if (y0 < 0) y0 = 0;
            int y1 = Math.min(y0 + blockSize, height);
            for (int bx = 0; bx < blocksX; bx++) {
                int x0 = Math.min(bx * blockSize, width - blockSize);
                if (x0 < 0) x0 = 0;
                int x1 = Math.min(x0 + blockSize, width);
                int sum = 0;
                int min = 255;
                int max = 0;
                int cnt = 0;
                for (int y = y0; y < y1; y++) {
                    int rowOff = y * rowStride;
                    for (int x = x0; x < x1; x++) {
                        int v = yPlane[rowOff + x] & 0xFF;
                        sum += v;
                        if (v < min) min = v;
                        if (v > max) max = v;
                        cnt++;
                    }
                }
                int avg = cnt > 0 ? sum / cnt : 128;
                if (max - min <= 24) {
                    avg = min / 2;
                    if (by > 0 && bx > 0) {
                        int neighbor =
                                (blockMeans[(by - 1) * blocksX + bx]
                                                + 2 * blockMeans[by * blocksX + (bx - 1)]
                                                + blockMeans[(by - 1) * blocksX + (bx - 1)])
                                        / 4;
                        if (min < neighbor) avg = neighbor;
                    }
                }
                blockMeans[by * blocksX + bx] = avg;
            }
        }

        boolean[] dark = new boolean[width * height];
        for (int by = 0; by < blocksY; by++) {
            int yStart = by * blockSize;
            int yEnd = Math.min(yStart + blockSize, height);
            int cy = Math.max(2, Math.min(blocksY - 3, by));
            for (int bx = 0; bx < blocksX; bx++) {
                int xStart = bx * blockSize;
                int xEnd = Math.min(xStart + blockSize, width);
                int cx = Math.max(2, Math.min(blocksX - 3, bx));
                int sum = 0;
                int count = 0;
                for (int dy = -2; dy <= 2; dy++) {
                    int yy = cy + dy;
                    if (yy < 0 || yy >= blocksY) continue;
                    for (int dx = -2; dx <= 2; dx++) {
                        int xx = cx + dx;
                        if (xx < 0 || xx >= blocksX) continue;
                        sum += blockMeans[yy * blocksX + xx];
                        count++;
                    }
                }
                int thresh = count > 0 ? sum / count : 128;
                for (int y = yStart; y < yEnd; y++) {
                    int srcOff = y * rowStride;
                    int dstOff = y * width;
                    for (int x = xStart; x < xEnd; x++) {
                        dark[dstOff + x] = (yPlane[srcOff + x] & 0xFF) <= thresh;
                    }
                }
            }
        }
        return dark;
    }

    // ---------------------------------------------------------------- Finder Pattern Locator

    private static final class FinderCenter {
        float x;
        float y;
        float moduleSize;
        int count;

        FinderCenter(float x, float y, float moduleSize) {
            this.x = x;
            this.y = y;
            this.moduleSize = moduleSize;
            this.count = 1;
        }

        boolean matches(float nx, float ny, float nMod) {
            float tol = Math.max(moduleSize * 1.5f, 4.0f);
            return Math.abs(nx - x) <= tol
                    && Math.abs(ny - y) <= tol
                    && Math.abs(nMod - moduleSize) <= Math.max(1.5f, moduleSize * 0.5f);
        }

        void combine(float nx, float ny, float nMod) {
            int next = count + 1;
            x = (count * x + nx) / next;
            y = (count * y + ny) / next;
            moduleSize = (count * moduleSize + nMod) / next;
            count = next;
        }
    }

    private static String decodeBinarized(boolean[] dark, int width, int height) {
        List<FinderCenter> centers = findFinderPatterns(dark, width, height, Math.max(1, height / 220));
        if (centers.size() < 3) {
            centers = findFinderPatterns(dark, width, height, 1);
        }
        if (centers.size() < 3) return null;

        Collections.sort(centers, (a, b) -> Integer.compare(b.count, a.count));
        int limit = Math.min(centers.size(), 6);
        for (int i = 0; i < limit; i++) {
            for (int j = i + 1; j < limit; j++) {
                for (int k = j + 1; k < limit; k++) {
                    String decoded =
                            tryDecodeFinderTriple(
                                    dark, width, height, centers.get(i), centers.get(j), centers.get(k));
                    if (decoded != null) return decoded;
                }
            }
        }
        return null;
    }

    private static List<FinderCenter> findFinderPatterns(
            boolean[] dark, int width, int height, int rowStep) {
        List<FinderCenter> centers = new ArrayList<>();
        int[] state = new int[5];
        for (int y = 0; y < height; y += rowStep) {
            Arrays.fill(state, 0);
            int curState = 0;
            int rowOff = y * width;
            for (int x = 0; x < width; x++) {
                if (dark[rowOff + x]) {
                    if ((curState & 1) == 1) curState++;
                    state[curState]++;
                } else {
                    if ((curState & 1) == 0) {
                        if (curState == 4) {
                            if (foundPatternRatio(state)) {
                                handlePossibleFinder(dark, width, height, state, y, x, centers);
                            }
                            state[0] = state[2];
                            state[1] = state[3];
                            state[2] = state[4];
                            state[3] = 1;
                            state[4] = 0;
                            curState = 3;
                        } else {
                            curState++;
                            state[curState]++;
                        }
                    } else {
                        state[curState]++;
                    }
                }
            }
            if (curState == 4 && foundPatternRatio(state)) {
                handlePossibleFinder(dark, width, height, state, y, width, centers);
            }
        }
        return centers;
    }

    private static boolean foundPatternRatio(int[] counts) {
        int total = 0;
        for (int i = 0; i < 5; i++) {
            if (counts[i] == 0) return false;
            total += counts[i];
        }
        if (total < 7) return false;
        float mod = total / 7.0f;
        float maxVar = mod * 0.6f;
        return Math.abs(mod - counts[0]) < maxVar
                && Math.abs(mod - counts[1]) < maxVar
                && Math.abs(3.0f * mod - counts[2]) < 3.0f * maxVar
                && Math.abs(mod - counts[3]) < maxVar
                && Math.abs(mod - counts[4]) < maxVar;
    }

    private static void handlePossibleFinder(
            boolean[] dark,
            int width,
            int height,
            int[] state,
            int row,
            int colEnd,
            List<FinderCenter> centers) {
        int totalH = state[0] + state[1] + state[2] + state[3] + state[4];
        float centerX = colEnd - state[4] - state[3] - state[2] / 2.0f;
        int ix = Math.max(0, Math.min(width - 1, Math.round(centerX)));
        float centerY = crossCheckVertical(dark, width, height, row, ix, state[2], totalH);
        if (Float.isNaN(centerY)) return;
        int iy = Math.max(0, Math.min(height - 1, Math.round(centerY)));
        float[] horiz = crossCheckHorizontal(dark, width, iy, ix, state[2], totalH);
        if (horiz == null) return;
        centerX = horiz[0];
        float modSize = horiz[1];
        for (FinderCenter c : centers) {
            if (c.matches(centerX, centerY, modSize)) {
                c.combine(centerX, centerY, modSize);
                return;
            }
        }
        centers.add(new FinderCenter(centerX, centerY, modSize));
    }

    private static float crossCheckVertical(
            boolean[] dark, int width, int height, int startY, int x, int maxCount, int origTotal) {
        int[] c = new int[5];
        int y = startY;
        while (y >= 0 && dark[y * width + x]) {
            c[2]++;
            y--;
        }
        if (y < 0) return Float.NaN;
        while (y >= 0 && !dark[y * width + x] && c[1] <= maxCount) {
            c[1]++;
            y--;
        }
        if (y < 0 || c[1] > maxCount) return Float.NaN;
        while (y >= 0 && dark[y * width + x] && c[0] <= maxCount) {
            c[0]++;
            y--;
        }
        if (c[0] > maxCount) return Float.NaN;

        y = startY + 1;
        while (y < height && dark[y * width + x]) {
            c[2]++;
            y++;
        }
        if (y == height) return Float.NaN;
        while (y < height && !dark[y * width + x] && c[3] < maxCount) {
            c[3]++;
            y++;
        }
        if (y == height || c[3] >= maxCount) return Float.NaN;
        while (y < height && dark[y * width + x] && c[4] < maxCount) {
            c[4]++;
            y++;
        }
        if (c[4] >= maxCount) return Float.NaN;

        int total = c[0] + c[1] + c[2] + c[3] + c[4];
        if (5 * Math.abs(total - origTotal) >= 2 * origTotal) return Float.NaN;
        return foundPatternRatio(c) ? (y - c[4] - c[3] - c[2] / 2.0f) : Float.NaN;
    }

    private static float[] crossCheckHorizontal(
            boolean[] dark, int width, int y, int startX, int maxCount, int origTotal) {
        int[] c = new int[5];
        int rowOff = y * width;
        int x = startX;
        while (x >= 0 && dark[rowOff + x]) {
            c[2]++;
            x--;
        }
        if (x < 0) return null;
        while (x >= 0 && !dark[rowOff + x] && c[1] <= maxCount) {
            c[1]++;
            x--;
        }
        if (x < 0 || c[1] > maxCount) return null;
        while (x >= 0 && dark[rowOff + x] && c[0] <= maxCount) {
            c[0]++;
            x--;
        }
        if (c[0] > maxCount) return null;

        x = startX + 1;
        while (x < width && dark[rowOff + x]) {
            c[2]++;
            x++;
        }
        if (x == width) return null;
        while (x < width && !dark[rowOff + x] && c[3] < maxCount) {
            c[3]++;
            x++;
        }
        if (x == width || c[3] >= maxCount) return null;
        while (x < width && dark[rowOff + x] && c[4] < maxCount) {
            c[4]++;
            x++;
        }
        if (c[4] >= maxCount) return null;

        int total = c[0] + c[1] + c[2] + c[3] + c[4];
        if (5 * Math.abs(total - origTotal) >= 2 * origTotal) return null;
        if (!foundPatternRatio(c)) return null;
        float centerX = x - c[4] - c[3] - c[2] / 2.0f;
        return new float[] {centerX, total / 7.0f};
    }

    // ---------------------------------------------------------------- Geometry & Sampling

    private static String tryDecodeFinderTriple(
            boolean[] dark,
            int width,
            int height,
            FinderCenter a,
            FinderCenter b,
            FinderCenter c) {
        float modMin = Math.min(a.moduleSize, Math.min(b.moduleSize, c.moduleSize));
        float modMax = Math.max(a.moduleSize, Math.max(b.moduleSize, c.moduleSize));
        if (modMin <= 0f || modMax / modMin > 2.2f) return null;

        // Longest side is the hypotenuse (TR <-> BL); opposite point is TL.
        double dab = dist(a, b);
        double dbc = dist(b, c);
        double dca = dist(c, a);
        FinderCenter tl;
        FinderCenter p1;
        FinderCenter p2;
        if (dbc >= dab && dbc >= dca) {
            tl = a;
            p1 = b;
            p2 = c;
        } else if (dca >= dab && dca >= dbc) {
            tl = b;
            p1 = a;
            p2 = c;
        } else {
            tl = c;
            p1 = a;
            p2 = b;
        }

        // Cross product in image coords (+x right, +y down): (TR - TL) x (BL - TL) > 0.
        double cross = (p1.x - tl.x) * (p2.y - tl.y) - (p1.y - tl.y) * (p2.x - tl.x);
        FinderCenter tr = cross > 0 ? p1 : p2;
        FinderCenter bl = cross > 0 ? p2 : p1;

        double dTop = dist(tl, tr);
        double dLeft = dist(tl, bl);
        if (dTop < 10.0 || dLeft < 10.0) return null;
        double ratio = Math.max(dTop, dLeft) / Math.min(dTop, dLeft);
        if (ratio > 1.6) return null;

        double avgMod = (tl.moduleSize + tr.moduleSize + bl.moduleSize) / 3.0;
        int estN = (int) Math.round(((dTop + dLeft) / (2.0 * avgMod))) + 7;
        int estVersion = Math.max(MIN_VERSION, Math.min(MAX_VERSION, Math.round((estN - 17) / 4.0f)));

        int[] versionOrder = {estVersion, estVersion - 1, estVersion + 1};
        for (int v : versionOrder) {
            if (v < MIN_VERSION || v > MAX_VERSION) continue;
            int n = 17 + 4 * v;
            float[] alignBr = null;
            if (v >= 2) {
                double scale = (double) (n - 10) / (double) (n - 7);
                double predX = tl.x + (tr.x - tl.x) * scale + (bl.x - tl.x) * scale;
                double predY = tl.y + (tr.y - tl.y) * scale + (bl.y - tl.y) * scale;
                alignBr = findAlignmentPattern(dark, width, height, (float) predX, (float) predY, (float) avgMod);
            }
            if (alignBr != null) {
                boolean[][] grid = samplePerspective(dark, width, height, n, tl, tr, bl, alignBr[0], alignBr[1]);
                String text = decodeModules(grid);
                if (text != null) return text;
            }
            boolean[][] affineGrid = sampleAffine(dark, width, height, n, tl, tr, bl);
            String text = decodeModules(affineGrid);
            if (text != null) return text;
        }
        return null;
    }

    private static double dist(FinderCenter a, FinderCenter b) {
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    private static float[] findAlignmentPattern(
            boolean[] dark, int width, int height, float estX, float estY, float modSize) {
        int radius = Math.max(6, Math.round(modSize * 4.5f));
        int minX = Math.max(0, Math.round(estX) - radius);
        int maxX = Math.min(width - 1, Math.round(estX) + radius);
        int minY = Math.max(0, Math.round(estY) - radius);
        int maxY = Math.min(height - 1, Math.round(estY) + radius);
        float bestDist = Float.MAX_VALUE;
        float[] best = null;
        int[] c = new int[5];
        for (int y = minY; y <= maxY; y++) {
            int rowOff = y * width;
            Arrays.fill(c, 0);
            int st = 0;
            for (int x = minX; x <= maxX; x++) {
                boolean isDark = dark[rowOff + x];
                if (isDark) {
                    if ((st & 1) == 1) st++;
                    c[st]++;
                } else {
                    if ((st & 1) == 0) {
                        if (st == 4) {
                            if (isAlign11111(c, modSize)) {
                                float cx = x - c[4] - c[3] - c[2] / 2.0f;
                                int ix = Math.max(0, Math.min(width - 1, Math.round(cx)));
                                float cy = crossCheckAlignVertical(dark, width, height, y, ix, modSize);
                                if (!Float.isNaN(cy)) {
                                    float d = (cx - estX) * (cx - estX) + (cy - estY) * (cy - estY);
                                    if (d < bestDist) {
                                        bestDist = d;
                                        best = new float[] {cx, cy};
                                    }
                                }
                            }
                            c[0] = c[2];
                            c[1] = c[3];
                            c[2] = c[4];
                            c[3] = 1;
                            c[4] = 0;
                            st = 3;
                        } else if (c[st] > 0) {
                            st++;
                            c[st]++;
                        }
                    } else {
                        c[st]++;
                    }
                }
            }
        }
        return best;
    }

    private static boolean isAlign11111(int[] c, float modSize) {
        float maxVar = Math.max(1.5f, modSize * 0.65f);
        for (int i = 0; i < 5; i++) {
            if (c[i] <= 0 || Math.abs(c[i] - modSize) > maxVar) return false;
        }
        return true;
    }

    private static float crossCheckAlignVertical(
            boolean[] dark, int width, int height, int startY, int x, float modSize) {
        int maxRun = Math.max(3, Math.round(modSize * 2.0f));
        int[] c = new int[5];
        int y = startY;
        while (y >= 0 && dark[y * width + x] && c[2] <= maxRun) {
            c[2]++;
            y--;
        }
        if (y < 0 || c[2] > maxRun) return Float.NaN;
        while (y >= 0 && !dark[y * width + x] && c[1] <= maxRun) {
            c[1]++;
            y--;
        }
        if (y < 0 || c[1] > maxRun) return Float.NaN;
        while (y >= 0 && dark[y * width + x] && c[0] <= maxRun) {
            c[0]++;
            y--;
        }
        if (c[0] > maxRun) return Float.NaN;

        y = startY + 1;
        while (y < height && dark[y * width + x] && c[2] <= maxRun) {
            c[2]++;
            y++;
        }
        if (y == height || c[2] > maxRun) return Float.NaN;
        while (y < height && !dark[y * width + x] && c[3] <= maxRun) {
            c[3]++;
            y++;
        }
        if (y == height || c[3] > maxRun) return Float.NaN;
        while (y < height && dark[y * width + x] && c[4] <= maxRun) {
            c[4]++;
            y++;
        }
        if (c[4] > maxRun) return Float.NaN;
        return isAlign11111(c, modSize) ? (y - c[4] - c[3] - c[2] / 2.0f) : Float.NaN;
    }

    private static boolean[][] sampleAffine(
            boolean[] dark, int width, int height, int n, FinderCenter tl, FinderCenter tr, FinderCenter bl) {
        double span = n - 7.0;
        double ux = (tr.x - tl.x) / span;
        double uy = (tr.y - tl.y) / span;
        double vx = (bl.x - tl.x) / span;
        double vy = (bl.y - tl.y) / span;
        boolean[][] grid = new boolean[n][n];
        for (int r = 0; r < n; r++) {
            double dr = r - 3.0;
            for (int c = 0; c < n; c++) {
                double dc = c - 3.0;
                int ix = (int) Math.round(tl.x + dc * ux + dr * vx);
                int iy = (int) Math.round(tl.y + dc * uy + dr * vy);
                if (ix >= 0 && ix < width && iy >= 0 && iy < height) {
                    grid[r][c] = dark[iy * width + ix];
                }
            }
        }
        return grid;
    }

    private static boolean[][] samplePerspective(
            boolean[] dark,
            int width,
            int height,
            int n,
            FinderCenter tl,
            FinderCenter tr,
            FinderCenter bl,
            float ax,
            float ay) {
        double[] srcU = {3.5, n - 3.5, 3.5, n - 6.5};
        double[] srcV = {3.5, 3.5, n - 3.5, n - 6.5};
        double[] dstX = {tl.x, tr.x, bl.x, ax};
        double[] dstY = {tl.y, tr.y, bl.y, ay};
        double[] h = solveHomography(srcU, srcV, dstX, dstY);
        if (h == null) return sampleAffine(dark, width, height, n, tl, tr, bl);

        boolean[][] grid = new boolean[n][n];
        for (int r = 0; r < n; r++) {
            double v = r + 0.5;
            for (int c = 0; c < n; c++) {
                double u = c + 0.5;
                double denom = h[6] * u + h[7] * v + 1.0;
                if (Math.abs(denom) < 1e-9) continue;
                int ix = (int) Math.round((h[0] * u + h[1] * v + h[2]) / denom);
                int iy = (int) Math.round((h[3] * u + h[4] * v + h[5]) / denom);
                if (ix >= 0 && ix < width && iy >= 0 && iy < height) {
                    grid[r][c] = dark[iy * width + ix];
                }
            }
        }
        return grid;
    }

    private static double[] solveHomography(
            double[] u, double[] v, double[] x, double[] y) {
        double[][] m = new double[8][9];
        for (int i = 0; i < 4; i++) {
            int r0 = i * 2;
            m[r0][0] = u[i];
            m[r0][1] = v[i];
            m[r0][2] = 1.0;
            m[r0][6] = -x[i] * u[i];
            m[r0][7] = -x[i] * v[i];
            m[r0][8] = x[i];

            int r1 = r0 + 1;
            m[r1][3] = u[i];
            m[r1][4] = v[i];
            m[r1][5] = 1.0;
            m[r1][6] = -y[i] * u[i];
            m[r1][7] = -y[i] * v[i];
            m[r1][8] = y[i];
        }
        for (int col = 0; col < 8; col++) {
            int pivot = col;
            for (int r = col + 1; r < 8; r++) {
                if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
            }
            if (Math.abs(m[pivot][col]) < 1e-12) return null;
            double[] tmp = m[col];
            m[col] = m[pivot];
            m[pivot] = tmp;
            double diag = m[col][col];
            for (int k = col; k < 9; k++) m[col][k] /= diag;
            for (int r = 0; r < 8; r++) {
                if (r == col) continue;
                double factor = m[r][col];
                if (factor == 0.0) continue;
                for (int k = col; k < 9; k++) {
                    m[r][k] -= factor * m[col][k];
                }
            }
        }
        double[] h = new double[8];
        for (int i = 0; i < 8; i++) h[i] = m[i][8];
        return h;
    }

    // ---------------------------------------------------------------- Format Info BCH(15, 5)

    private static final class FormatCandidate {
        final int eccLevel;
        final int mask;
        final int distance;

        FormatCandidate(int eccLevel, int mask, int distance) {
            this.eccLevel = eccLevel;
            this.mask = mask;
            this.distance = distance;
        }
    }

    private static int bchFormat(int data5) {
        int d = data5 << 10;
        for (int i = 14; i >= 10; i--) {
            if (((d >>> i) & 1) != 0) d ^= (0x537 << (i - 10));
        }
        return ((data5 << 10) | d) ^ 0x5412;
    }

    private static List<FormatCandidate> extractFormatCandidates(boolean[][] modules) {
        int n = modules.length;
        // Standard ISO/IEC 18004 Copy 1 (MSB at (8,0) .. LSB at (0,8))
        int stdCopy1 = 0;
        for (int i = 0; i <= 5; i++) stdCopy1 = (stdCopy1 << 1) | (modules[8][i] ? 1 : 0);
        stdCopy1 = (stdCopy1 << 1) | (modules[8][7] ? 1 : 0);
        stdCopy1 = (stdCopy1 << 1) | (modules[8][8] ? 1 : 0);
        stdCopy1 = (stdCopy1 << 1) | (modules[7][8] ? 1 : 0);
        for (int i = 5; i >= 0; i--) stdCopy1 = (stdCopy1 << 1) | (modules[i][8] ? 1 : 0);

        // Standard ISO/IEC 18004 Copy 2 (MSB at (8,n-1) .. LSB at (n-1,8))
        int stdCopy2 = 0;
        for (int i = n - 1; i >= n - 8; i--) stdCopy2 = (stdCopy2 << 1) | (modules[8][i] ? 1 : 0);
        for (int i = n - 7; i < n; i++) stdCopy2 = (stdCopy2 << 1) | (modules[i][8] ? 1 : 0);

        // Astra Desktop src/core/qrCode.ts Copy 1 (LSB at (8,0) .. MSB at (0,8))
        int lsbCopy1 = 0;
        for (int i = 0; i <= 5; i++) if (modules[8][i]) lsbCopy1 |= (1 << i);
        if (modules[8][7]) lsbCopy1 |= (1 << 6);
        if (modules[8][8]) lsbCopy1 |= (1 << 7);
        if (modules[7][8]) lsbCopy1 |= (1 << 8);
        for (int i = 9; i < 15; i++) if (modules[14 - i][8]) lsbCopy1 |= (1 << i);

        // Astra Desktop src/core/qrCode.ts Copy 2 (LSB at (n-1,8) .. MSB at (8,n-1))
        int lsbCopy2 = 0;
        for (int i = 0; i < 8; i++) if (modules[n - 1 - i][8]) lsbCopy2 |= (1 << i);
        for (int i = 8; i < 15; i++) if (modules[8][n - 15 + i]) lsbCopy2 |= (1 << i);

        int[] rawReadings = {stdCopy1, stdCopy2, lsbCopy1, lsbCopy2};
        List<FormatCandidate> out = new ArrayList<>();
        for (int raw : rawReadings) {
            int bestData5 = -1;
            int bestDist = 4;
            for (int data5 = 0; data5 < 32; data5++) {
                int dist = Integer.bitCount(raw ^ FORMAT_LOOKUP_CODEWORDS[data5]);
                if (dist < bestDist) {
                    bestDist = dist;
                    bestData5 = data5;
                }
            }
            if (bestData5 >= 0) {
                int ecBits = (bestData5 >>> 3) & 0x3;
                int mask = bestData5 & 0x7;
                int eccLevel = ecBits == 0b01 ? ECC_L : (ecBits == 0b00 ? ECC_M : -1);
                if (eccLevel != -1) {
                    addUniqueCandidate(out, eccLevel, mask, bestDist);
                }
            }
        }
        Collections.sort(out, Comparator.comparingInt(a -> a.distance));
        return out;
    }

    private static void addUniqueCandidate(
            List<FormatCandidate> list, int eccLevel, int mask, int distance) {
        for (int i = 0; i < list.size(); i++) {
            FormatCandidate existing = list.get(i);
            if (existing.eccLevel == eccLevel && existing.mask == mask) {
                if (distance < existing.distance) {
                    list.set(i, new FormatCandidate(eccLevel, mask, distance));
                }
                return;
            }
        }
        list.add(new FormatCandidate(eccLevel, mask, distance));
    }

    // ---------------------------------------------------------------- Unmask, RS, Bitstream

    private static VersionSpec getSpec(int version, int eccLevel) {
        int idx = version - 1;
        if (idx < 0 || idx >= SPECS_L.length) return null;
        return eccLevel == ECC_L ? SPECS_L[idx] : (eccLevel == ECC_M ? SPECS_M[idx] : null);
    }

    private static boolean maskBit(int mask, int r, int c) {
        switch (mask) {
            case 0:
                return ((r + c) & 1) == 0;
            case 1:
                return (r & 1) == 0;
            case 2:
                return (c % 3) == 0;
            case 3:
                return ((r + c) % 3) == 0;
            case 4:
                return (((r / 2) + (c / 3)) & 1) == 0;
            case 5:
                return ((r * c) % 2) + ((r * c) % 3) == 0;
            case 6:
                return ((((r * c) % 2) + ((r * c) % 3)) & 1) == 0;
            default:
                return ((((r + c) % 2) + ((r * c) % 3)) & 1) == 0;
        }
    }

    private static boolean[][] buildReservedMask(VersionSpec spec) {
        int n = 17 + 4 * spec.version;
        boolean[][] res = new boolean[n][n];
        // Finders + separators
        markRect(res, 0, 0, 9, 9); // includes format strip around top-left
        markRect(res, 0, n - 8, 9, n); // top-right finder + format strip
        markRect(res, n - 8, 0, n, 9); // bottom-left finder + format strip + dark module
        // Timing patterns
        for (int i = 8; i < n - 8; i++) {
            res[6][i] = true;
            res[i][6] = true;
        }
        // Alignment patterns
        for (int ar : spec.alignCenters) {
            for (int ac : spec.alignCenters) {
                if (res[ar][ac]) continue;
                markRect(res, ar - 2, ac - 2, ar + 3, ac + 3);
            }
        }
        // Version info blocks (v >= 7)
        if (spec.version >= 7) {
            markRect(res, 0, n - 11, 6, n - 8);
            markRect(res, n - 11, 0, n - 8, 6);
        }
        return res;
    }

    private static void markRect(boolean[][] grid, int r0, int c0, int r1, int c1) {
        int n = grid.length;
        for (int r = Math.max(0, r0); r < Math.min(n, r1); r++) {
            for (int c = Math.max(0, c0); c < Math.min(n, c1); c++) {
                grid[r][c] = true;
            }
        }
    }

    private static String decodeWithSpec(boolean[][] modules, VersionSpec spec, int mask) {
        int n = modules.length;
        boolean[][] reserved = buildReservedMask(spec);
        byte[] rawCodewords = new byte[spec.totalCodewords];
        int cwIdx = 0;
        int curByte = 0;
        int bitCount = 0;

        for (int right = n - 1; right >= 1; right -= 2) {
            if (right == 6) right = 5;
            boolean upward = (((n - 1 - right) >> 1) & 1) == 0;
            for (int step = 0; step < n; step++) {
                int r = upward ? (n - 1 - step) : step;
                for (int offset = 0; offset < 2; offset++) {
                    int c = right - offset;
                    if (reserved[r][c]) continue;
                    boolean bit = modules[r][c] ^ maskBit(mask, r, c);
                    curByte = (curByte << 1) | (bit ? 1 : 0);
                    bitCount++;
                    if (bitCount == 8) {
                        if (cwIdx < rawCodewords.length) {
                            rawCodewords[cwIdx++] = (byte) curByte;
                        }
                        curByte = 0;
                        bitCount = 0;
                    }
                }
            }
        }
        if (cwIdx < spec.totalCodewords) return null;

        int totalBlocks = spec.g1Blocks + spec.g2Blocks;
        int[][] blocks = new int[totalBlocks][];
        int[] blockDataLens = new int[totalBlocks];
        for (int i = 0; i < spec.g1Blocks; i++) {
            blockDataLens[i] = spec.g1Data;
            blocks[i] = new int[spec.g1Data + spec.eccPerBlock];
        }
        for (int i = 0; i < spec.g2Blocks; i++) {
            int idx = spec.g1Blocks + i;
            blockDataLens[idx] = spec.g2Data;
            blocks[idx] = new int[spec.g2Data + spec.eccPerBlock];
        }

        int pos = 0;
        int maxDataLen = Math.max(spec.g1Data, spec.g2Data);
        for (int col = 0; col < maxDataLen; col++) {
            for (int b = 0; b < totalBlocks; b++) {
                if (col < blockDataLens[b]) {
                    blocks[b][col] = rawCodewords[pos++] & 0xFF;
                }
            }
        }
        for (int col = 0; col < spec.eccPerBlock; col++) {
            for (int b = 0; b < totalBlocks; b++) {
                blocks[b][blockDataLens[b] + col] = rawCodewords[pos++] & 0xFF;
            }
        }

        byte[] dataBytes = new byte[spec.dataCodewords];
        int outPos = 0;
        for (int b = 0; b < totalBlocks; b++) {
            if (!reedSolomonCorrect(blocks[b], spec.eccPerBlock)) {
                return null;
            }
            for (int i = 0; i < blockDataLens[b]; i++) {
                dataBytes[outPos++] = (byte) blocks[b][i];
            }
        }
        return decodeDataBitstream(dataBytes, spec.version);
    }

    // ---------------------------------------------------------------- GF(256) Reed-Solomon

    private static int gfMul(int a, int b) {
        if (a == 0 || b == 0) return 0;
        return GF_EXP[(GF_LOG[a] + GF_LOG[b]) % 255];
    }

    private static int gfInv(int a) {
        if (a == 0) throw new ArithmeticException("GF(256) division by zero");
        return GF_EXP[255 - GF_LOG[a]];
    }

    private static int polyDegree(int[] p) {
        for (int i = p.length - 1; i >= 0; i--) {
            if (p[i] != 0) return i;
        }
        return -1;
    }

    private static int polyEval(int[] p, int x) {
        int sum = 0;
        int pow = 1;
        for (int coef : p) {
            if (coef != 0) sum ^= gfMul(coef, pow);
            pow = gfMul(pow, x);
        }
        return sum;
    }

    private static int[] polyTrim(int[] p) {
        int deg = polyDegree(p);
        if (deg < 0) return new int[] {0};
        return Arrays.copyOf(p, deg + 1);
    }

    private static int[] polyAdd(int[] a, int[] b) {
        int len = Math.max(a.length, b.length);
        int[] out = new int[len];
        for (int i = 0; i < a.length; i++) out[i] ^= a[i];
        for (int i = 0; i < b.length; i++) out[i] ^= b[i];
        return polyTrim(out);
    }

    private static int[] polyMul(int[] a, int[] b) {
        int[] out = new int[a.length + b.length - 1];
        for (int i = 0; i < a.length; i++) {
            if (a[i] == 0) continue;
            for (int j = 0; j < b.length; j++) {
                if (b[j] == 0) continue;
                out[i + j] ^= gfMul(a[i], b[j]);
            }
        }
        return polyTrim(out);
    }

    private static int[] polyScale(int[] a, int factor) {
        int[] out = new int[a.length];
        for (int i = 0; i < a.length; i++) out[i] = gfMul(a[i], factor);
        return polyTrim(out);
    }

    /**
     * Corrects up to {@code eccLen / 2} byte errors in {@code codeword} in place using GF(256)
     * Euclidean algorithm + Chien search + Forney formula ({@code fcr = 0}).
     */
    static boolean reedSolomonCorrect(int[] codeword, int eccLen) {
        int n = codeword.length;
        int[] syndromes = new int[eccLen];
        boolean hasError = false;
        for (int j = 0; j < eccLen; j++) {
            int val = 0;
            int alphaJ = GF_EXP[j];
            for (int b : codeword) {
                val = gfMul(val, alphaJ) ^ (b & 0xFF);
            }
            syndromes[j] = val;
            if (val != 0) hasError = true;
        }
        if (!hasError) return true;

        int[] rPrev = new int[eccLen + 1];
        rPrev[eccLen] = 1; // x^eccLen
        int[] rCurr = polyTrim(syndromes);
        int[] tPrev = new int[] {0};
        int[] tCurr = new int[] {1};
        int maxErrors = eccLen / 2;

        while (polyDegree(rCurr) >= maxErrors) {
            if (polyDegree(rCurr) < 0) return false;
            int[] q = new int[Math.max(1, polyDegree(rPrev) - polyDegree(rCurr) + 1)];
            int[] rem = Arrays.copyOf(rPrev, rPrev.length);
            int dCurr = polyDegree(rCurr);
            int leadInv = gfInv(rCurr[dCurr]);
            while (polyDegree(rem) >= dCurr && polyDegree(rem) >= 0) {
                int dRem = polyDegree(rem);
                int shift = dRem - dCurr;
                int scale = gfMul(rem[dRem], leadInv);
                q[shift] ^= scale;
                for (int i = 0; i <= dCurr; i++) {
                    rem[i + shift] ^= gfMul(rCurr[i], scale);
                }
                rem = polyTrim(rem);
            }
            int[] nextT = polyAdd(tPrev, polyMul(polyTrim(q), tCurr));
            rPrev = rCurr;
            rCurr = rem;
            tPrev = tCurr;
            tCurr = nextT;
        }

        if (tCurr.length == 0 || tCurr[0] == 0) return false;
        int invZero = gfInv(tCurr[0]);
        int[] sigma = polyScale(tCurr, invZero);
        int[] omega = polyScale(rCurr, invZero);
        int errCount = polyDegree(sigma);
        if (errCount <= 0 || errCount > maxErrors) return false;

        int[] errLocations = new int[errCount];
        int[] errPowers = new int[errCount];
        int found = 0;
        for (int k = 0; k < n && found < errCount; k++) {
            int x = GF_EXP[k];
            int xInv = gfInv(x);
            if (polyEval(sigma, xInv) == 0) {
                errLocations[found] = n - 1 - k;
                errPowers[found] = x;
                found++;
            }
        }
        if (found != errCount) return false;

        for (int m = 0; m < errCount; m++) {
            int xiInv = gfInv(errPowers[m]);
            int denom = 1;
            for (int j = 0; j < errCount; j++) {
                if (j == m) continue;
                denom = gfMul(denom, 1 ^ gfMul(errPowers[j], xiInv));
            }
            if (denom == 0) return false;
            int mag = gfMul(polyEval(omega, xiInv), gfInv(denom));
            codeword[errLocations[m]] ^= mag;
        }

        // Verify all syndromes are zero after correction.
        for (int j = 0; j < eccLen; j++) {
            int val = 0;
            int alphaJ = GF_EXP[j];
            for (int b : codeword) {
                val = gfMul(val, alphaJ) ^ (b & 0xFF);
            }
            if (val != 0) return false;
        }
        return true;
    }

    // ---------------------------------------------------------------- Bitstream Parser

    private static final class BitReader {
        private final byte[] bytes;
        private int bitPos;

        BitReader(byte[] bytes) {
            this.bytes = bytes;
        }

        int available() {
            return bytes.length * 8 - bitPos;
        }

        int readBits(int count) {
            if (count < 0 || count > 24 || count > available()) return -1;
            int out = 0;
            for (int i = 0; i < count; i++) {
                int byteIdx = bitPos >> 3;
                int shift = 7 - (bitPos & 7);
                out = (out << 1) | ((bytes[byteIdx] >>> shift) & 1);
                bitPos++;
            }
            return out;
        }
    }

    private static String decodeDataBitstream(byte[] data, int version) {
        BitReader br = new BitReader(data);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        boolean sawSegment = false;
        while (br.available() >= 4) {
            int mode = br.readBits(4);
            if (mode == 0) break; // Terminator
            if (mode == 0b0100) {
                // Byte mode
                int countBits = version <= 9 ? 8 : 16;
                int count = br.readBits(countBits);
                if (count < 0 || br.available() < count * 8) return null;
                for (int i = 0; i < count; i++) {
                    int b = br.readBits(8);
                    if (b < 0) return null;
                    out.write(b);
                }
                sawSegment = true;
            } else if (mode == 0b0010) {
                // Alphanumeric mode
                int countBits = version <= 9 ? 9 : 11;
                int count = br.readBits(countBits);
                if (count < 0) return null;
                int rem = count;
                while (rem >= 2) {
                    int v = br.readBits(11);
                    if (v < 0 || v >= 45 * 45) return null;
                    out.write(ALPHANUMERIC_TABLE.charAt(v / 45));
                    out.write(ALPHANUMERIC_TABLE.charAt(v % 45));
                    rem -= 2;
                }
                if (rem == 1) {
                    int v = br.readBits(6);
                    if (v < 0 || v >= 45) return null;
                    out.write(ALPHANUMERIC_TABLE.charAt(v));
                }
                sawSegment = true;
            } else if (mode == 0b0001) {
                // Numeric mode
                int countBits = version <= 9 ? 10 : 12;
                int count = br.readBits(countBits);
                if (count < 0) return null;
                int rem = count;
                while (rem >= 3) {
                    int v = br.readBits(10);
                    if (v < 0 || v >= 1000) return null;
                    out.write('0' + (v / 100));
                    out.write('0' + ((v / 10) % 10));
                    out.write('0' + (v % 10));
                    rem -= 3;
                }
                if (rem == 2) {
                    int v = br.readBits(7);
                    if (v < 0 || v >= 100) return null;
                    out.write('0' + (v / 10));
                    out.write('0' + (v % 10));
                } else if (rem == 1) {
                    int v = br.readBits(4);
                    if (v < 0 || v >= 10) return null;
                    out.write('0' + v);
                }
                sawSegment = true;
            } else {
                return null;
            }
        }
        if (!sawSegment || out.size() == 0) return null;
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }
}
