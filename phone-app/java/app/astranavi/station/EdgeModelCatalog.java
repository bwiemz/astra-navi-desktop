package app.astranavi.station;

import android.app.ActivityManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.BatteryManager;
import android.os.PowerManager;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Hardware-gated 3-tier offline multimodal edge model catalog for Android.
 *
 * Strictly permits ONLY open Apache-2.0 and MIT model families. Dynamically evaluates device
 * RAM (ActivityManager.MemoryInfo.totalMem), thermal state (PowerManager.getCurrentThermalStatus),
 * battery charge (>= 20%), flagship opt-in preference, and whether the pre-packaged APK native
 * edge library is available.
 *
 * Hard SELinux W^X rule: only read-only SHA-256-pinned model weights (.gguf / .litertlm) under
 * app models storage are permitted; executable code or shared libraries from app-writable paths
 * are strictly forbidden.
 */
public final class EdgeModelCatalog {
    static final long GIB = 1024L * 1024L * 1024L;
    static final long RAM_TIER_1_MIN_BYTES = 5_800_000_000L; // 6 GB class devices
    static final long RAM_TIER_2_MIN_BYTES = 7_500_000_000L; // 8 GB class devices
    static final long RAM_TIER_3_MIN_BYTES = 11_500_000_000L; // 12 GB flagship class devices
    static final int MIN_BATTERY_PERCENT = 20;
    static final int MAX_AUDIO_IN_SECONDS = 30;
    static final String SMOLLM2_SHA256 =
            "2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d";
    private static final Pattern SHA256_HEX = Pattern.compile("^[0-9a-fA-F]{64}$");

    public enum EdgeTier {
        TIER_0_PURE_JAVA,
        TIER_1_NATIVE_FAST,
        TIER_2_MULTIMODAL,
        TIER_3_FLAGSHIP
    }

    public static final class ModelSpec {
        public final String id;
        public final String displayName;
        public final EdgeTier tier;
        public final String license;
        public final String weightExtension;
        public final String defaultFileName;
        public final String pinnedSha256;
        public final long minRamBytes;
        public final int estimatedRamMb;
        public final boolean supportsVision;
        public final boolean supportsAudioIn;
        public final int maxAudioSeconds;
        public final boolean requiresNativeEdge;
        public final boolean requiresFlagshipOptIn;

        ModelSpec(
                String id,
                String displayName,
                EdgeTier tier,
                String license,
                String weightExtension,
                String defaultFileName,
                String pinnedSha256,
                long minRamBytes,
                int estimatedRamMb,
                boolean supportsVision,
                boolean supportsAudioIn,
                int maxAudioSeconds,
                boolean requiresNativeEdge,
                boolean requiresFlagshipOptIn) {
            this.id = id;
            this.displayName = displayName;
            this.tier = tier;
            this.license = license;
            this.weightExtension = weightExtension;
            this.defaultFileName = defaultFileName;
            this.pinnedSha256 = pinnedSha256;
            this.minRamBytes = minRamBytes;
            this.estimatedRamMb = estimatedRamMb;
            this.supportsVision = supportsVision;
            this.supportsAudioIn = supportsAudioIn;
            this.maxAudioSeconds = maxAudioSeconds;
            this.requiresNativeEdge = requiresNativeEdge;
            this.requiresFlagshipOptIn = requiresFlagshipOptIn;
        }
    }

    public static final class HardwareSelection {
        public final EdgeTier tier;
        public final ModelSpec recommendedModel;
        public final List<ModelSpec> eligibleModels;
        public final long totalRamBytes;
        public final int thermalStatus;
        public final int batteryPercent;
        public final boolean nativeEdgeAvailable;
        public final boolean flagshipOptIn;
        public final String reason;

        HardwareSelection(
                EdgeTier tier,
                ModelSpec recommendedModel,
                List<ModelSpec> eligibleModels,
                long totalRamBytes,
                int thermalStatus,
                int batteryPercent,
                boolean nativeEdgeAvailable,
                boolean flagshipOptIn,
                String reason) {
            this.tier = tier;
            this.recommendedModel = recommendedModel;
            this.eligibleModels = Collections.unmodifiableList(eligibleModels);
            this.totalRamBytes = totalRamBytes;
            this.thermalStatus = thermalStatus;
            this.batteryPercent = batteryPercent;
            this.nativeEdgeAvailable = nativeEdgeAvailable;
            this.flagshipOptIn = flagshipOptIn;
            this.reason = reason;
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                JSONArray eligibleIds = new JSONArray();
                for (ModelSpec m : eligibleModels) {
                    eligibleIds.put(m.id);
                }
                obj.put("tier", tier.name())
                        .put("recommendedModelId", recommendedModel.id)
                        .put("recommendedModelName", recommendedModel.displayName)
                        .put("recommendedLicense", recommendedModel.license)
                        .put("supportsVision", recommendedModel.supportsVision)
                        .put("supportsAudioIn", recommendedModel.supportsAudioIn)
                        .put("maxAudioSeconds", recommendedModel.maxAudioSeconds)
                        .put("eligibleModelIds", eligibleIds)
                        .put("totalRamBytes", totalRamBytes)
                        .put("thermalStatus", thermalStatus)
                        .put("batteryPercent", batteryPercent)
                        .put("nativeEdgeAvailable", nativeEdgeAvailable)
                        .put("flagshipOptIn", flagshipOptIn)
                        .put("reason", reason);
            } catch (Exception ignored) {
                // ignore JSON serialization issues
            }
            return obj;
        }
    }

    public static final ModelSpec SMOLLM2_135M =
            new ModelSpec(
                    "smollm2-135m",
                    "SmolLM2-135M",
                    EdgeTier.TIER_0_PURE_JAVA,
                    "Apache-2.0",
                    ".gguf",
                    "SmolLM2-135M-Instruct-Q4_K_M.gguf",
                    SMOLLM2_SHA256,
                    0L,
                    180,
                    false,
                    false,
                    0,
                    false,
                    false);

    public static final ModelSpec QWEN35_08B =
            new ModelSpec(
                    "qwen3.5-0.8b",
                    "Qwen3.5-0.8B",
                    EdgeTier.TIER_1_NATIVE_FAST,
                    "Apache-2.0",
                    ".gguf",
                    "qwen3.5-0.8b-q4_k_m.gguf",
                    "",
                    RAM_TIER_1_MIN_BYTES,
                    600,
                    false,
                    false,
                    0,
                    true,
                    false);

    public static final ModelSpec QWEN35_2B =
            new ModelSpec(
                    "qwen3.5-2b",
                    "Qwen3.5-2B",
                    EdgeTier.TIER_1_NATIVE_FAST,
                    "Apache-2.0",
                    ".gguf",
                    "qwen3.5-2b-q4_k_m.gguf",
                    "",
                    RAM_TIER_2_MIN_BYTES,
                    1450,
                    true,
                    false,
                    0,
                    true,
                    false);

    public static final ModelSpec GEMMA4_E2B =
            new ModelSpec(
                    "gemma-4-e2b",
                    "Gemma 4 E2B",
                    EdgeTier.TIER_2_MULTIMODAL,
                    "Apache-2.0",
                    ".litertlm",
                    "gemma-4-e2b-it-int4.litertlm",
                    "",
                    RAM_TIER_2_MIN_BYTES,
                    2560,
                    true,
                    true,
                    MAX_AUDIO_IN_SECONDS,
                    true,
                    false);

    public static final ModelSpec GEMMA4_E4B =
            new ModelSpec(
                    "gemma-4-e4b",
                    "Gemma 4 E4B",
                    EdgeTier.TIER_3_FLAGSHIP,
                    "Apache-2.0",
                    ".litertlm",
                    "gemma-4-e4b-it-int4.litertlm",
                    "",
                    RAM_TIER_3_MIN_BYTES,
                    4608,
                    true,
                    true,
                    MAX_AUDIO_IN_SECONDS,
                    true,
                    true);

    private static final List<ModelSpec> CATALOG =
            Collections.unmodifiableList(
                    Arrays.asList(SMOLLM2_135M, QWEN35_08B, QWEN35_2B, GEMMA4_E2B, GEMMA4_E4B));

    private EdgeModelCatalog() {}

    public static List<ModelSpec> allApprovedModels() {
        return CATALOG;
    }

    public static boolean isAllowedLicense(String license) {
        return "Apache-2.0".equals(license) || "MIT".equals(license);
    }

    public static ModelSpec findApprovedById(String modelId) {
        if (modelId == null) return null;
        String clean = modelId.trim().toLowerCase(Locale.ROOT);
        for (ModelSpec spec : CATALOG) {
            if (spec.id.equals(clean) && isAllowedLicense(spec.license)) {
                return spec;
            }
        }
        return null;
    }

    public static HardwareSelection evaluateHardware(
            long totalRamBytes,
            int thermalStatus,
            int batteryPercent,
            boolean nativeEdgeAvailable,
            boolean flagshipOptIn) {
        if (batteryPercent >= 0 && batteryPercent < MIN_BATTERY_PERCENT) {
            return new HardwareSelection(
                    EdgeTier.TIER_0_PURE_JAVA,
                    SMOLLM2_135M,
                    Collections.singletonList(SMOLLM2_135M),
                    totalRamBytes,
                    thermalStatus,
                    batteryPercent,
                    nativeEdgeAvailable,
                    flagshipOptIn,
                    "battery_below_20pct");
        }
        if (thermalStatus >= PowerManager.THERMAL_STATUS_SEVERE) {
            return new HardwareSelection(
                    EdgeTier.TIER_0_PURE_JAVA,
                    SMOLLM2_135M,
                    Collections.singletonList(SMOLLM2_135M),
                    totalRamBytes,
                    thermalStatus,
                    batteryPercent,
                    nativeEdgeAvailable,
                    flagshipOptIn,
                    "thermal_severe_throttle");
        }
        if (!nativeEdgeAvailable) {
            return new HardwareSelection(
                    EdgeTier.TIER_0_PURE_JAVA,
                    SMOLLM2_135M,
                    Collections.singletonList(SMOLLM2_135M),
                    totalRamBytes,
                    thermalStatus,
                    batteryPercent,
                    false,
                    flagshipOptIn,
                    "pure_java_apk");
        }
        if (totalRamBytes < RAM_TIER_1_MIN_BYTES) {
            return new HardwareSelection(
                    EdgeTier.TIER_0_PURE_JAVA,
                    SMOLLM2_135M,
                    Collections.singletonList(SMOLLM2_135M),
                    totalRamBytes,
                    thermalStatus,
                    batteryPercent,
                    true,
                    flagshipOptIn,
                    "ram_below_6gb");
        }

        // Moderate thermal pressure caps to lightweight Tier 1 (Qwen3.5-0.8B)
        if (thermalStatus >= PowerManager.THERMAL_STATUS_MODERATE) {
            return new HardwareSelection(
                    EdgeTier.TIER_1_NATIVE_FAST,
                    QWEN35_08B,
                    Arrays.asList(QWEN35_08B, SMOLLM2_135M),
                    totalRamBytes,
                    thermalStatus,
                    batteryPercent,
                    true,
                    flagshipOptIn,
                    "thermal_moderate_cap");
        }

        if (totalRamBytes >= RAM_TIER_3_MIN_BYTES && flagshipOptIn) {
            return new HardwareSelection(
                    EdgeTier.TIER_3_FLAGSHIP,
                    GEMMA4_E4B,
                    Arrays.asList(GEMMA4_E4B, GEMMA4_E2B, QWEN35_2B, QWEN35_08B, SMOLLM2_135M),
                    totalRamBytes,
                    thermalStatus,
                    batteryPercent,
                    true,
                    true,
                    "flagship_12gb_opt_in");
        }

        if (totalRamBytes >= RAM_TIER_2_MIN_BYTES) {
            String reason =
                    totalRamBytes >= RAM_TIER_3_MIN_BYTES
                            ? "ram_12gb_flagship_opt_in_off"
                            : "ram_8gb_multimodal";
            return new HardwareSelection(
                    EdgeTier.TIER_2_MULTIMODAL,
                    GEMMA4_E2B,
                    Arrays.asList(GEMMA4_E2B, QWEN35_2B, QWEN35_08B, SMOLLM2_135M),
                    totalRamBytes,
                    thermalStatus,
                    batteryPercent,
                    true,
                    flagshipOptIn,
                    reason);
        }

        return new HardwareSelection(
                EdgeTier.TIER_1_NATIVE_FAST,
                QWEN35_08B,
                Arrays.asList(QWEN35_08B, SMOLLM2_135M),
                totalRamBytes,
                thermalStatus,
                batteryPercent,
                true,
                flagshipOptIn,
                "ram_6gb_native_fast");
    }

    public static HardwareSelection probeDevice(Context context, boolean nativeEdgeAvailable) {
        long totalRam = readTotalMemoryBytes(context);
        int thermal = readThermalStatus(context);
        int battery = readBatteryPercent(context);
        boolean flagshipOptIn = CompanionStateStore.isEdgeFlagshipOptIn(context);
        return evaluateHardware(totalRam, thermal, battery, nativeEdgeAvailable, flagshipOptIn);
    }

    static long readTotalMemoryBytes(Context context) {
        if (context == null) return 0L;
        ActivityManager am = context.getSystemService(ActivityManager.class);
        if (am == null) return 0L;
        ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
        am.getMemoryInfo(mi);
        return Math.max(0L, mi.totalMem);
    }

    static int readThermalStatus(Context context) {
        if (context == null) return PowerManager.THERMAL_STATUS_NONE;
        PowerManager pm = context.getSystemService(PowerManager.class);
        return pm == null ? PowerManager.THERMAL_STATUS_NONE : pm.getCurrentThermalStatus();
    }

    static int readBatteryPercent(Context context) {
        if (context == null) return 100;
        try {
            BatteryManager bm = context.getSystemService(BatteryManager.class);
            if (bm != null) {
                int cap = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
                if (cap >= 0 && cap <= 100) return cap;
            }
            Intent status =
                    context.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (status != null) {
                int level = status.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = status.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
                if (level >= 0 && scale > 0) {
                    return Math.min(100, Math.max(0, (level * 100) / scale));
                }
            }
        } catch (Exception ignored) {
            // Best-effort battery read
        }
        return 100;
    }

    /**
     * Enforces the SELinux W^X boundary: only non-executable .gguf / .litertlm weight files
     * inside app models storage are permitted; shared libraries (.so) or escaped paths are refused.
     */
    public static boolean isSafeReadOnlyWeightFile(Context context, File candidate) {
        if (context == null || candidate == null || !candidate.isFile()) return false;
        String lower = candidate.getName().toLowerCase(Locale.ROOT);
        if (!lower.endsWith(".gguf") && !lower.endsWith(".litertlm")) {
            return false;
        }
        if (candidate.canExecute()) {
            return false;
        }
        try {
            String canon = candidate.getCanonicalPath();
            List<File> allowedRoots = new ArrayList<>();
            allowedRoots.add(new File(context.getFilesDir(), "models"));
            File ext = context.getExternalFilesDir("models");
            if (ext != null) allowedRoots.add(ext);
            for (File root : allowedRoots) {
                String rootCanon = root.getCanonicalPath();
                String prefix = rootCanon.endsWith(File.separator) ? rootCanon : (rootCanon + File.separator);
                if (canon.startsWith(prefix)) {
                    return true;
                }
            }
        } catch (IOException ignored) {
            return false;
        }
        return false;
    }

    /** Verifies a read-only model weight file against a 64-hex SHA-256 pin in constant time. */
    public static boolean verifyWeightSha256(File weightFile, String expectedSha256Hex) {
        if (weightFile == null
                || !weightFile.isFile()
                || expectedSha256Hex == null
                || !SHA256_HEX.matcher(expectedSha256Hex.trim()).matches()) {
            return false;
        }
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[65_536];
            try (InputStream in = new FileInputStream(weightFile)) {
                int n;
                while ((n = in.read(buf)) != -1) {
                    md.update(buf, 0, n);
                }
            }
            byte[] digest = md.digest();
            StringBuilder hex = new StringBuilder(64);
            for (byte b : digest) {
                hex.append(String.format(Locale.ROOT, "%02x", b));
            }
            byte[] actualBytes = hex.toString().getBytes(StandardCharsets.US_ASCII);
            byte[] expectedBytes =
                    expectedSha256Hex.trim().toLowerCase(Locale.ROOT).getBytes(StandardCharsets.US_ASCII);
            return MessageDigest.isEqual(actualBytes, expectedBytes);
        } catch (Exception ignored) {
            return false;
        }
    }

    public static File modelsDir(Context context) {
        return new File(context.getFilesDir(), "models");
    }
}
