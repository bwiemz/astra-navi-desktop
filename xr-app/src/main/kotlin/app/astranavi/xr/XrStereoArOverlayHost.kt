package app.astranavi.xr

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

/**
 * Tethered OpenXR Stereo AR (`XREAL Aura` ~70 deg FoV) 6DoF Room-Anchor & 3D Spatial Object
 * Pin Overlay composable (`xr-app/src/main/kotlin/app/astranavi/xr/XrStereoArOverlayHost.kt`).
 *
 * Renders read-only 6DoF room-anchor drift telemetry (`< 3.0 cm` target) and projected 3D
 * Room Digital Twin spatial object pins received over pre-transmit DER-pinned
 * `X25519MLKEM768` TLS from Station — strictly zero fake demo buttons and zero bundled 3D engine.
 */
object XrStereoArOverlayHost {
    @Composable
    fun StereoArPinOverlayCard(
        anchor: XrStereoArAnchorController.RoomAnchorState,
        stereo: XrStereoArAnchorController.StereoProjectionState,
        projectedPins: List<XrStereoArAnchorController.ProjectedStereoPin>,
    ) {
        val driftCm = anchor.currentDriftMeters * 100.0
        val visiblePins = projectedPins.filter { it.visibleInFov }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .background(Color(0xD90A1324), RoundedCornerShape(16.dp))
                .padding(12.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = String.format(
                        Locale.US,
                        "%s %.0f° FoV Stereo AR · %.0f Hz · 6DoF Drift %.2f cm (%s)",
                        stereo.deviceName,
                        stereo.diagonalFovDeg,
                        stereo.stereoRenderHz,
                        driftCm,
                        if (anchor.driftWithin3Cm) "LOCKED <3cm" else "RELOCALIZING",
                    ),
                    color = if (anchor.driftWithin3Cm) Color(0xFF7DD3FC) else Color(0xFFFCA5A5),
                    fontSize = 13.sp,
                )
                Text(
                    text = "Transport: ${stereo.transportTlsGroup} Pinned TLS · Anchor: ${anchor.anchorId} · Relocalizations: ${anchor.relocalizationCount}",
                    color = Color(0xFF94A3B8),
                    fontSize = 11.sp,
                )
                if (visiblePins.isEmpty()) {
                    Text(
                        text = "0 spatial object pins currently inside 70° FoV.",
                        color = Color(0xFF94A3B8),
                        fontSize = 12.sp,
                    )
                } else {
                    visiblePins.take(6).forEach { projected ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "${projected.pin.label} (${projected.pin.roomZone})",
                                color = Color(0xFFF8FAFC),
                                fontSize = 13.sp,
                            )
                            Text(
                                text = String.format(
                                    Locale.US,
                                    "%.2fm · L(%.2f,%.2f)",
                                    projected.distanceMeters,
                                    projected.leftNdcX,
                                    projected.leftNdcY,
                                ),
                                color = Color(0xFFBAE6FD),
                                fontSize = 12.sp,
                            )
                        }
                    }
                }
            }
        }
    }
}
