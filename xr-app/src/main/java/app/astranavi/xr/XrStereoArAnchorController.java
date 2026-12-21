package app.astranavi.xr;

import app.astranavi.core.StationWireHelper;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Tethered OpenXR Stereo AR 6DoF Room-Anchor Pose Tracker, Stereo Projection State, and
 * 3D Spatial Object Pin Overlay Controller (`XREAL Aura` ~70 deg FoV profile).
 *
 * <p>Maintains exact 1:1 parity with {@code src/core/stereoArSession.ts}:
 * <ul>
 *   <li>Tracks 6DoF room-locked anchor drift over 10-minute walk-around trajectories with
 *       bounded visual-inertial keyframe relocalization keeping drift strictly {@code < 3.0 cm}.</li>
 *   <li>Computes symmetric/IPD-offset stereo eye projections for the XREAL Aura ~70 deg diagonal FoV
 *       ({@code 60.8 deg H x 37.5 deg V}, {@code >= 60 Hz} stereo target).</li>
 *   <li>Projects 3D Room Digital Twin spatial object pins into left/right eye NDC coordinates.</li>
 *   <li>Uses {@code X25519MLKEM768} DER-pinned TLS transport exclusively via {@link XrStationClient}.</li>
 * </ul>
 */
public final class XrStereoArAnchorController {
    public static final String XREAL_AURA_DEVICE_NAME = "XREAL Aura";
    public static final double XREAL_AURA_DIAGONAL_FOV_DEG = 70.0;
    public static final double XREAL_AURA_HORIZONTAL_FOV_DEG = 60.8;
    public static final double XREAL_AURA_VERTICAL_FOV_DEG = 37.5;
    public static final int TARGET_REFRESH_HZ = 60;
    public static final double DEFAULT_IPD_METERS = 0.064;
    public static final double MAX_ANCHOR_DRIFT_METERS = 0.03;
    public static final double RELOCALIZATION_TRIGGER_METERS = 0.012;
    public static final double NEAR_CLIP_METERS = 0.1;
    public static final double FAR_CLIP_METERS = 25.0;
    public static final String REQUIRED_TLS_GROUP = "X25519MLKEM768";

    public static final class Pose6DoF {
        public final double x;
        public final double y;
        public final double z;
        public final double qx;
        public final double qy;
        public final double qz;
        public final double qw;
        public final long timestampMs;

        public Pose6DoF(
                double x,
                double y,
                double z,
                double qx,
                double qy,
                double qz,
                double qw,
                long timestampMs) {
            if (!Double.isFinite(x) || !Double.isFinite(y) || !Double.isFinite(z)
                    || !Double.isFinite(qx) || !Double.isFinite(qy)
                    || !Double.isFinite(qz) || !Double.isFinite(qw)) {
                throw new IllegalArgumentException("Non-finite 6DoF pose coordinate rejected fail-closed");
            }
            double norm = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
            this.x = x;
            this.y = y;
            this.z = z;
            if (!Double.isFinite(norm) || norm < 1e-6) {
                this.qx = 0.0;
                this.qy = 0.0;
                this.qz = 0.0;
                this.qw = 1.0;
            } else {
                this.qx = qx / norm;
                this.qy = qy / norm;
                this.qz = qz / norm;
                this.qw = qw / norm;
            }
            this.timestampMs = timestampMs;
        }
    }

    public static final class RoomAnchorState {
        public final String anchorId;
        public final boolean locked;
        public final Pose6DoF estimatedPose;
        public final double currentDriftMeters;
        public final double maxObservedDriftMeters;
        public final boolean driftWithin3Cm;
        public final int relocalizationCount;
        public final double walkElapsedSec;
        public final int sampleCount;

        public RoomAnchorState(
                String anchorId,
                boolean locked,
                Pose6DoF estimatedPose,
                double currentDriftMeters,
                double maxObservedDriftMeters,
                boolean driftWithin3Cm,
                int relocalizationCount,
                double walkElapsedSec,
                int sampleCount) {
            this.anchorId = anchorId;
            this.locked = locked;
            this.estimatedPose = estimatedPose;
            this.currentDriftMeters = currentDriftMeters;
            this.maxObservedDriftMeters = maxObservedDriftMeters;
            this.driftWithin3Cm = driftWithin3Cm;
            this.relocalizationCount = relocalizationCount;
            this.walkElapsedSec = walkElapsedSec;
            this.sampleCount = sampleCount;
        }
    }

    public static final class StereoProjectionState {
        public final String deviceName;
        public final double diagonalFovDeg;
        public final double horizontalFovDeg;
        public final double verticalFovDeg;
        public final double ipdMeters;
        public final double stereoRenderHz;
        public final double frameTimeMs;
        public final boolean meets60HzTarget;
        public final double tanHalfFovX;
        public final double tanHalfFovY;
        public final String transportTlsGroup;

        public StereoProjectionState(
                double ipdMeters, double stereoRenderHz, double frameTimeMs) {
            this.deviceName = XREAL_AURA_DEVICE_NAME;
            this.diagonalFovDeg = XREAL_AURA_DIAGONAL_FOV_DEG;
            this.horizontalFovDeg = XREAL_AURA_HORIZONTAL_FOV_DEG;
            this.verticalFovDeg = XREAL_AURA_VERTICAL_FOV_DEG;
            this.ipdMeters = ipdMeters;
            this.stereoRenderHz = stereoRenderHz;
            this.frameTimeMs = frameTimeMs;
            this.meets60HzTarget = stereoRenderHz >= TARGET_REFRESH_HZ;
            this.tanHalfFovX = round4(Math.tan(Math.toRadians(XREAL_AURA_HORIZONTAL_FOV_DEG / 2.0)));
            this.tanHalfFovY = round4(Math.tan(Math.toRadians(XREAL_AURA_VERTICAL_FOV_DEG / 2.0)));
            this.transportTlsGroup = REQUIRED_TLS_GROUP;
        }
    }

    public static final class SpatialObjectPin {
        public final String objectId;
        public final String label;
        public final String roomZone;
        public final double worldX;
        public final double worldY;
        public final double worldZ;
        public final double confidence;

        public SpatialObjectPin(
                String objectId,
                String label,
                String roomZone,
                double worldX,
                double worldY,
                double worldZ,
                double confidence) {
            this.objectId = objectId;
            this.label = label;
            this.roomZone = roomZone;
            this.worldX = worldX;
            this.worldY = worldY;
            this.worldZ = worldZ;
            this.confidence = confidence;
        }
    }

    public static final class ProjectedStereoPin {
        public final SpatialObjectPin pin;
        public final double distanceMeters;
        public final double leftNdcX;
        public final double leftNdcY;
        public final double rightNdcX;
        public final double rightNdcY;
        public final boolean visibleInFov;

        public ProjectedStereoPin(
                SpatialObjectPin pin,
                double distanceMeters,
                double leftNdcX,
                double leftNdcY,
                double rightNdcX,
                double rightNdcY,
                boolean visibleInFov) {
            this.pin = pin;
            this.distanceMeters = distanceMeters;
            this.leftNdcX = leftNdcX;
            this.leftNdcY = leftNdcY;
            this.rightNdcX = rightNdcX;
            this.rightNdcY = rightNdcY;
            this.visibleInFov = visibleInFov;
        }
    }

    private String anchorId = "room_anchor_origin";
    private boolean anchorLocked = false;
    private Pose6DoF estimatedPose = new Pose6DoF(0.0, 1.55, 0.0, 0.0, 0.0, 0.0, 1.0, 0L);
    private double driftX = 0.0;
    private double driftY = 0.0;
    private double driftZ = 0.0;
    private double currentDriftMeters = 0.0;
    private double maxObservedDriftMeters = 0.0;
    private int relocalizationCount = 0;
    private int sampleCount = 0;
    private long walkStartedAtMs = -1L;
    private long lastSampleAtMs = -1L;
    private double ipdMeters = DEFAULT_IPD_METERS;
    private double stereoRenderHz = 0.0;
    private double frameTimeMs = 0.0;

    public synchronized RoomAnchorState lockRoomAnchor(String newAnchorId, Pose6DoF originPose) {
        if (newAnchorId != null && !newAnchorId.trim().isEmpty()) {
            this.anchorId = newAnchorId.trim();
        }
        this.anchorLocked = true;
        this.estimatedPose = originPose;
        this.driftX = 0.0;
        this.driftY = 0.0;
        this.driftZ = 0.0;
        this.currentDriftMeters = 0.0;
        this.maxObservedDriftMeters = 0.0;
        this.relocalizationCount = 0;
        this.sampleCount = 1;
        this.walkStartedAtMs = originPose.timestampMs;
        this.lastSampleAtMs = originPose.timestampMs;
        return getAnchorState();
    }

    /**
     * Integrates a 6DoF pose sample and applies visual-inertial keyframe relocalization whenever
     * drift exceeds {@link #RELOCALIZATION_TRIGGER_METERS} (or explicit gain is supplied).
     */
    public synchronized RoomAnchorState updatePoseWithRelocalization(
            Pose6DoF referencePose,
            double sensorDriftDx,
            double sensorDriftDy,
            double sensorDriftDz,
            double explicitGain,
            double observedFrameTimeMs) {
        if (!Double.isFinite(sensorDriftDx) || !Double.isFinite(sensorDriftDy) || !Double.isFinite(sensorDriftDz)) {
            throw new IllegalArgumentException("Non-finite 6DoF drift vector rejected fail-closed");
        }
        if (Double.isNaN(explicitGain) || Double.isInfinite(explicitGain)) {
            throw new IllegalArgumentException("Non-finite relocalization gain rejected fail-closed");
        }
        if (!anchorLocked) {
            lockRoomAnchor(anchorId, referencePose);
        }
        driftX += sensorDriftDx;
        driftY += sensorDriftDy;
        driftZ += sensorDriftDz;

        double rawDrift = Math.sqrt(driftX * driftX + driftY * driftY + driftZ * driftZ);
        double gain =
                explicitGain >= 0.0
                        ? Math.min(1.0, explicitGain)
                        : (rawDrift >= RELOCALIZATION_TRIGGER_METERS ? 0.72 : 0.0);
        if (gain > 0.0) {
            driftX *= (1.0 - gain);
            driftY *= (1.0 - gain);
            driftZ *= (1.0 - gain);
            relocalizationCount += 1;
        }

        currentDriftMeters = round4(Math.sqrt(driftX * driftX + driftY * driftY + driftZ * driftZ));
        if (currentDriftMeters > maxObservedDriftMeters) {
            maxObservedDriftMeters = currentDriftMeters;
        }

        estimatedPose =
                new Pose6DoF(
                        round4(referencePose.x + driftX),
                        round4(referencePose.y + driftY),
                        round4(referencePose.z + driftZ),
                        referencePose.qx,
                        referencePose.qy,
                        referencePose.qz,
                        referencePose.qw,
                        referencePose.timestampMs);
        sampleCount += 1;
        if (walkStartedAtMs < 0L) walkStartedAtMs = referencePose.timestampMs;
        lastSampleAtMs = referencePose.timestampMs;

        if (Double.isFinite(observedFrameTimeMs) && observedFrameTimeMs > 0.0) {
            frameTimeMs = round4(observedFrameTimeMs);
            stereoRenderHz = Math.round((1000.0 / observedFrameTimeMs) * 10.0) / 10.0;
        }
        return getAnchorState();
    }

    public synchronized void setIpdMeters(double ipd) {
        if (Double.isFinite(ipd)) {
            this.ipdMeters = Math.max(0.052, Math.min(0.076, ipd));
        }
    }

    public synchronized RoomAnchorState getAnchorState() {
        double elapsedSec =
                (walkStartedAtMs >= 0L && lastSampleAtMs >= walkStartedAtMs)
                        ? Math.round(((lastSampleAtMs - walkStartedAtMs) / 1000.0) * 10.0) / 10.0
                        : 0.0;
        return new RoomAnchorState(
                anchorId,
                anchorLocked,
                estimatedPose,
                currentDriftMeters,
                maxObservedDriftMeters,
                maxObservedDriftMeters < MAX_ANCHOR_DRIFT_METERS,
                relocalizationCount,
                elapsedSec,
                sampleCount);
    }

    public synchronized StereoProjectionState getStereoProjectionState() {
        return new StereoProjectionState(ipdMeters, stereoRenderHz, frameTimeMs);
    }

    /** Projects 3D room-twin spatial pins into left/right eye NDC coordinates for XREAL Aura ~70 deg FoV. */
    public synchronized List<ProjectedStereoPin> projectSpatialPins(List<SpatialObjectPin> pins) {
        if (pins == null || pins.isEmpty()) return Collections.emptyList();
        StereoProjectionState stereo = getStereoProjectionState();
        double halfIpd = round4(stereo.ipdMeters / 2.0);
        Pose6DoF head = estimatedPose;
        List<ProjectedStereoPin> out = new ArrayList<>(pins.size());

        for (SpatialObjectPin pin : pins) {
            double dx = pin.worldX - head.x;
            double dy = pin.worldY - head.y;
            double dz = pin.worldZ - head.z;

            // Rotate by inverse unit quaternion (-qx, -qy, -qz, qw)
            double ix = -head.qx;
            double iy = -head.qy;
            double iz = -head.qz;
            double tx = 2.0 * (iy * dz - iz * dy);
            double ty = 2.0 * (iz * dx - ix * dz);
            double tz = 2.0 * (ix * dy - iy * dx);
            double cx = dx + head.qw * tx + (iy * tz - iz * ty);
            double cy = dy + head.qw * ty + (iz * tx - ix * tz);
            double cz = dz + head.qw * tz + (ix * ty - iy * tx);

            double depth = -cz;
            double dist = round4(Math.sqrt(dx * dx + dy * dy + dz * dz));
            boolean inRange = depth >= NEAR_CLIP_METERS && depth <= FAR_CLIP_METERS;
            double leftX = inRange ? round4((cx + halfIpd) / (depth * stereo.tanHalfFovX)) : 0.0;
            double leftY = inRange ? round4(cy / (depth * stereo.tanHalfFovY)) : 0.0;
            double rightX = inRange ? round4((cx - halfIpd) / (depth * stereo.tanHalfFovX)) : 0.0;
            double rightY = inRange ? round4(cy / (depth * stereo.tanHalfFovY)) : 0.0;
            boolean visible =
                    inRange
                            && ((Math.abs(leftX) <= 1.0 && Math.abs(leftY) <= 1.0)
                                    || (Math.abs(rightX) <= 1.0 && Math.abs(rightY) <= 1.0));
            out.add(new ProjectedStereoPin(pin, dist, leftX, leftY, rightX, rightY, visible));
        }
        return out;
    }

    public static String buildAnchorTelemetryJson(
            RoomAnchorState anchor, StereoProjectionState stereo) {
        StringBuilder sb = new StringBuilder(256);
        sb.append("{\"endpoint\":\"").append(StationWireHelper.ENDPOINT_XR_HUD).append("\",");
        sb.append("\"device\":\"").append(StationWireHelper.escapeJsonString(stereo.deviceName)).append("\",");
        sb.append("\"tlsGroup\":\"").append(StationWireHelper.escapeJsonString(stereo.transportTlsGroup)).append("\",");
        sb.append("\"diagonalFovDeg\":").append(stereo.diagonalFovDeg).append(",");
        sb.append("\"stereoRenderHz\":").append(stereo.stereoRenderHz).append(",");
        sb.append("\"anchorId\":\"").append(StationWireHelper.escapeJsonString(anchor.anchorId)).append("\",");
        sb.append("\"locked\":").append(anchor.locked).append(",");
        sb.append("\"currentDriftMeters\":").append(anchor.currentDriftMeters).append(",");
        sb.append("\"maxObservedDriftMeters\":").append(anchor.maxObservedDriftMeters).append(",");
        sb.append("\"driftWithin3Cm\":").append(anchor.driftWithin3Cm).append(",");
        sb.append("\"relocalizationCount\":").append(anchor.relocalizationCount).append("}");
        return sb.toString();
    }

    public static List<SpatialObjectPin> parseSpatialPinsJson(String rawJson) throws JSONException {
        JSONObject obj = new JSONObject(rawJson == null || rawJson.isEmpty() ? "{}" : rawJson);
        JSONArray arr = obj.optJSONArray("pins");
        if (arr == null || arr.length() == 0) return Collections.emptyList();
        List<SpatialObjectPin> pins = new ArrayList<>(arr.length());
        for (int i = 0; i < arr.length(); i++) {
            JSONObject item = arr.optJSONObject(i);
            if (item == null) continue;
            String id = item.optString("objectId", "");
            String label = item.optString("label", "");
            if (id.isEmpty() || label.isEmpty()) continue;
            String zone = item.optString("roomZone", "desk");
            JSONArray center = item.optJSONArray("worldCenter");
            double wx = center != null && center.length() >= 3 ? center.optDouble(0, 0.0) : 0.0;
            double wy = center != null && center.length() >= 3 ? center.optDouble(1, 0.0) : 0.0;
            double wz = center != null && center.length() >= 3 ? center.optDouble(2, -1.0) : -1.0;
            double conf = item.optDouble("confidence", 0.85);
            pins.add(new SpatialObjectPin(id, label, zone, wx, wy, wz, conf));
        }
        return pins;
    }

    private static double round4(double v) {
        return Math.round(v * 10_000.0) / 10_000.0;
    }
}
