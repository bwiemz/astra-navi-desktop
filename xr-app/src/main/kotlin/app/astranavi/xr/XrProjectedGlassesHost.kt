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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Isolated Jetpack Projected / Jetpack Compose Glimmer 2D HUD surface adapter.
 *
 * Alpha API churn in `androidx.xr.glimmer:glimmer:1.0.0-alpha24` and
 * `androidx.xr.projected:projected:1.0.0-alpha16` is confined strictly to this file and
 * `XrGlimmerHudActivity.kt` so `station-client-core`, `phone-app`, and `wear-app` stay zero-XR.
 *
 * Phase v8.1 Track 2 adds silent OpenXR gaze-dwell (`>= 250 ms`) + hand-pinch / double-pinch /
 * head-nod ambient micro-gesture hooks (plus reserved `emg_pinch` / `emg_flick` compatibility)
 * for `< 300 ms` silent HUD dismiss, snooze, and safe-card confirmation while keeping `pcOnly`
 * actions strictly blocked fail-closed.
 *
 * Strictly thin 2D panels only — ZERO 3D engine!
 */
object XrProjectedGlassesHost {
    /**
     * Builds a validated ambient micro-gesture HID frame for silent gaze+pinch or head-nod HUD
     * interaction. Always assigns a monotonic sequence number via `XrStationClient.nextGestureSequence()`.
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
     * 1. Subtle peripheral status pill (with ambient gaze+pinch readiness indicator)
     * 2. Live captions / transcript card with silent head-nod / gaze+pinch dismiss
     * 3. Safe approval card supporting silent gaze+pinch `confirm_safe` / `snooze` / `dismiss`
     *    while keeping fail-closed `pcOnly` refusal active
     */
    @Composable
    fun GlimmerHudSurface(
        snapshot: XrStationClient.HudSnapshot,
        ambientGestureStatus: String = "Gaze+Pinch Ready (<300 ms · >=250 ms dwell)",
        onApproveSafeCard: (XrStationClient.ApprovalCard) -> Unit,
        onDenyCard: (XrStationClient.ApprovalCard) -> Unit,
        onDismissCaption: () -> Unit,
        onAmbientGesture: (XrStationClient.AmbientGestureEvent, XrStationClient.ApprovalCard?) -> Unit =
            { _, _ -> },
    ) {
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

            // 2. Live captions / transcript card
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color(0xD90B1120), RoundedCornerShape(16.dp))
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
                                Text("Clear", color = Color(0xFF94A3B8), fontSize = 12.sp)
                            }
                            OutlinedButton(
                                onClick = {
                                    onAmbientGesture(
                                        createAmbientGestureEvent(
                                            modality = XrApprovalGuard.MODALITY_HEAD_NOD_DISMISS,
                                            cardId = "hud_caption",
                                            requestedAction = XrApprovalGuard.ACTION_DISMISS,
                                        ),
                                        null,
                                    )
                                    onDismissCaption()
                                },
                            ) {
                                Text("Silent Nod Dismiss", color = Color(0xFF94A3B8), fontSize = 12.sp)
                            }
                        }
                    }
                }
            }

            // 3. Safe approval card with fail-closed `pcOnly` high-impact exclusions + ambient gaze+pinch
            val card = snapshot.pendingApproval
            if (card != null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xE6111827), RoundedCornerShape(16.dp))
                        .padding(14.dp),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = card.title,
                            color = Color(0xFFF8FAFC),
                            fontSize = 15.sp,
                        )
                        if (!card.guardDecision.allowedOnXr || card.pcOnly) {
                            // High-impact shell / file-write / credential / payment refused on XR (both 1-tap & gaze+pinch)!
                            Text(
                                text = "PC-Only Action — Approve on Desktop (${card.guardDecision.code})",
                                color = Color(0xFFFCA5A5),
                                fontSize = 13.sp,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                OutlinedButton(onClick = { onDenyCard(card) }) {
                                    Text("Deny")
                                }
                                OutlinedButton(
                                    onClick = {
                                        onAmbientGesture(
                                            createAmbientGestureEvent(
                                                modality = XrApprovalGuard.MODALITY_HEAD_NOD_DISMISS,
                                                cardId = card.approvalId,
                                                requestedAction = XrApprovalGuard.ACTION_DISMISS,
                                            ),
                                            card,
                                        )
                                    },
                                ) {
                                    Text("Silent Dismiss")
                                }
                            }
                        } else {
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                Button(
                                    onClick = {
                                        onAmbientGesture(
                                            createAmbientGestureEvent(
                                                modality = XrApprovalGuard.MODALITY_HAND_PINCH,
                                                cardId = card.approvalId,
                                                requestedAction = XrApprovalGuard.ACTION_CONFIRM_SAFE,
                                            ),
                                            card,
                                        )
                                    },
                                ) {
                                    Text("Gaze+Pinch Confirm")
                                }
                                OutlinedButton(
                                    onClick = {
                                        onAmbientGesture(
                                            createAmbientGestureEvent(
                                                modality = XrApprovalGuard.MODALITY_DOUBLE_PINCH,
                                                cardId = card.approvalId,
                                                requestedAction = XrApprovalGuard.ACTION_SNOOZE,
                                            ),
                                            card,
                                        )
                                    },
                                ) {
                                    Text("Double-Pinch Snooze")
                                }
                                OutlinedButton(onClick = { onApproveSafeCard(card) }) {
                                    Text("1-Tap")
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
}
