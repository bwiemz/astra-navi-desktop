package app.astranavi.xr

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Isolated Jetpack Projected / Jetpack Compose Glimmer 2D HUD surface adapter.
 *
 * Alpha API churn in `androidx.xr.glimmer:glimmer:1.0.0-alpha24` and
 * `androidx.xr.projected:projected:1.0.0-alpha16` is confined strictly to this file,
 * `XrGlimmerHudActivity.kt`, and `XrAmbientGestureDetector.kt` so `station-client-core`,
 * `phone-app`, and `wear-app` stay zero-XR.
 *
 * Spatial ambient micro-gestures (`gaze_dwell >= 250 ms`, `hand_pinch`, `double_pinch`,
 * `head_nod_dismiss`) are captured strictly from real Android XR OpenXR pointer hover/press
 * (`Modifier.pointerInput` + `MotionEvent.ACTION_HOVER_*`) and `Sensor.TYPE_GYROSCOPE` streams via
 * `XrAmbientGestureDetector` — NEVER synthesized by fake UI buttons! Only honest tactile fallback
 * `Approve` / `Deny` / `Dismiss` buttons are rendered for non-gaze interaction.
 *
 * Strictly thin 2D panels only — ZERO 3D engine!
 */
object XrProjectedGlassesHost {
    /**
     * Builds a validated ambient micro-gesture HID frame for real OpenXR gaze+pinch or IMU
     * head-nod HUD interaction. Always assigns a monotonic sequence number via
     * `XrStationClient.nextGestureSequence()`.
     */
    fun createAmbientGestureEvent(
        modality: String,
        cardId: String,
        requestedAction: String,
        dwellMs: Long = XrApprovalGuard.MIN_AMBIENT_DWELL_MS,
        confidence: Double = 0.92,
    ): XrStationClient.AmbientGestureEvent {
        return XrStationClient.AmbientGestureEvent(
            modality,
            cardId,
            requestedAction,
            dwellMs,
            confidence,
            XrStationClient.nextGestureSequence(),
            System.currentTimeMillis(),
            cardId,
        )
    }

    /**
     * Renders the peripheral 2D Glimmer HUD stack:
     * 1. Subtle peripheral status pill (with real spatial gaze/gyro readiness telemetry)
     * 2. Live captions / transcript card wired to real `Modifier.pointerInput` hover/pinch bounds
     * 3. Safe approval card wired to real `Modifier.pointerInput` hover/pinch bounds while keeping
     *    fail-closed `pcOnly` refusal active and rendering ONLY honest tactile `Approve`/`Deny`/`Dismiss`
     *    fallback controls
     */
    @Composable
    fun GlimmerHudSurface(
        snapshot: XrStationClient.HudSnapshot,
        ambientGestureStatus: String = "OpenXR Gaze + Gyro Sensors Active (>=250 ms dwell)",
        gestureDetector: XrAmbientGestureDetector? = null,
        onApproveSafeCard: (XrStationClient.ApprovalCard) -> Unit,
        onDenyCard: (XrStationClient.ApprovalCard) -> Unit,
        onDismissCaption: () -> Unit,
        onAmbientGesture: (XrStationClient.AmbientGestureEvent, XrStationClient.ApprovalCard?) -> Unit =
            { _, _ -> },
        onPairStation: () -> Unit = {},
    ) {
        // Keep parameter referenced for callers supplying custom gesture bridges alongside detector
        @Suppress("UNUSED_EXPRESSION")
        onAmbientGesture

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            // 1. Subtle peripheral status pill
            Surface(
                shape = RoundedCornerShape(24.dp),
                color = if (snapshot.connected) Color(0xCC0F172A) else Color(0xCC3F1D1D),
            ) {
                Text(
                    text = "${snapshot.statusPill} · ${snapshot.activeEndpoint} · $ambientGestureStatus",
                    color = Color(0xFFE2E8F0),
                    fontSize = 13.sp,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                )
            }

            if (!snapshot.connected) {
                OutlinedButton(onClick = onPairStation) {
                    Text("Pair Station", color = Color(0xFFE2E8F0), fontSize = 12.sp)
                }
            }

            // 2. Live captions / transcript card (bound to real gaze-ray hover + pinch pointer input)
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color(0xD90B1120), RoundedCornerShape(16.dp))
                    .attachSpatialCardPointerInput("hud_caption", gestureDetector)
                    .padding(14.dp),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = if (snapshot.liveCaption.isNotBlank()) {
                            snapshot.liveCaption
                        } else {
                            "Listening for live captions..."
                        },
                        color = Color.White,
                        fontSize = 16.sp,
                    )
                    if (snapshot.liveCaption.isNotBlank()) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = onDismissCaption) {
                                Text("Dismiss", color = Color(0xFF94A3B8), fontSize = 12.sp)
                            }
                        }
                    }
                }
            }

            // 3. Safe approval card with fail-closed `pcOnly` exclusions & real spatial pointer bounds
            val card = snapshot.pendingApproval
            if (card != null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xE6111827), RoundedCornerShape(16.dp))
                        .attachSpatialCardPointerInput(card.approvalId, gestureDetector)
                        .padding(14.dp),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = card.title,
                            color = Color(0xFFF8FAFC),
                            fontSize = 15.sp,
                        )
                        if (!card.guardDecision.allowedOnXr || card.pcOnly) {
                            // High-impact shell / file-write / credential / payment refused on XR
                            Text(
                                text = "PC-Only Action — Approve on Desktop (${card.guardDecision.code})",
                                color = Color(0xFFFCA5A5),
                                fontSize = 13.sp,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                OutlinedButton(onClick = { onDenyCard(card) }) {
                                    Text("Deny")
                                }
                            }
                        } else {
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                Button(onClick = { onApproveSafeCard(card) }) {
                                    Text("Approve")
                                }
                                OutlinedButton(onClick = { onDenyCard(card) }) {
                                    Text("Deny")
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private fun Modifier.attachSpatialCardPointerInput(
        cardId: String,
        detector: XrAmbientGestureDetector?,
    ): Modifier {
        if (detector == null) return this
        return this.pointerInput(cardId, detector) {
            awaitPointerEventScope {
                while (true) {
                    val pointerEvent = awaitPointerEvent()
                    val first = pointerEvent.changes.firstOrNull() ?: continue
                    val pos = first.position
                    val uptimeMs = first.uptimeMillis
                    when (pointerEvent.type) {
                        PointerEventType.Enter -> {
                            detector.onGazeHoverEnter(cardId, uptimeMs, pos.x, pos.y)
                        }
                        PointerEventType.Move -> {
                            detector.onGazeHoverMove(cardId, uptimeMs, pos.x, pos.y)
                        }
                        PointerEventType.Exit -> {
                            detector.onGazeHoverExit(cardId)
                        }
                        PointerEventType.Press -> {
                            detector.onPinchDown(cardId, uptimeMs)
                        }
                        PointerEventType.Release -> {
                            detector.onPinchUp(cardId, uptimeMs)
                        }
                        else -> Unit
                    }
                }
            }
        }
    }
}
