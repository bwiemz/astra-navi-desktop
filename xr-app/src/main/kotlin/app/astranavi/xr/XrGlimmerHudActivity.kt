package app.astranavi.xr

import android.content.Context
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.astranavi.core.StationWireHelper
import java.util.concurrent.Executors

/**
 * Thin 2D Android XR Glimmer / Jetpack Projected companion HUD activity targeting
 * Samsung Galaxy XR & XREAL Aura.
 *
 * - Enforces `FLAG_SECURE` so captions and approval cards are protected from screen capture.
 * - Uses `XrStationClient` -> `station-client-core` (`PinnedTls` SHA-256 + `TokenVault`).
 * - Publishes `xr_hud` presence heartbeats so Station's 5-endpoint lease ledger delivers
 *   alerts exclusively without duplicating across Desktop / Phone / Watch / Room Voice PE.
 * - Routes OpenXR gaze-dwell (`>= 250 ms`) + hand-pinch / double-pinch / head-nod micro-gestures
 *   via `XrStationClient.submitAmbientGesture` with fail-closed `XrApprovalGuard` `pcOnly` refusal
 *   on all shell, file-write, credential, and payment actions.
 */
class XrGlimmerHudActivity : ComponentActivity() {
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private var hudSnapshot by mutableStateOf(
        XrStationClient.HudSnapshot(
            false,
            "Astra · Connecting",
            "",
            StationWireHelper.ENDPOINT_XR_HUD,
            null,
        ),
    )
    private var ambientGestureStatus by mutableStateOf(
        "Gaze+Pinch Ready (<300 ms · >=250 ms dwell)",
    )

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)

        val prefs = getSharedPreferences(XrStationClient.PREFS_NAME, Context.MODE_PRIVATE)
        refreshFromStation(prefs)

        setContent {
            XrProjectedGlassesHost.GlimmerHudSurface(
                snapshot = hudSnapshot,
                ambientGestureStatus = ambientGestureStatus,
                onApproveSafeCard = { card ->
                    ioExecutor.execute {
                        XrStationClient.submitOneTapApproval(prefs, card, true, null)
                        refreshFromStation(prefs)
                    }
                },
                onDenyCard = { card ->
                    ioExecutor.execute {
                        XrStationClient.submitOneTapApproval(prefs, card, false, null)
                        refreshFromStation(prefs)
                    }
                },
                onDismissCaption = {
                    hudSnapshot = XrStationClient.HudSnapshot(
                        hudSnapshot.connected,
                        hudSnapshot.statusPill,
                        "",
                        hudSnapshot.activeEndpoint,
                        hudSnapshot.pendingApproval,
                    )
                },
                onAmbientGesture = { event, targetCard ->
                    ioExecutor.execute {
                        val startedAt = System.nanoTime()
                        val outcome = XrStationClient.submitAmbientGesture(prefs, event, targetCard)
                        val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L
                        runOnUiThread {
                            ambientGestureStatus = if (outcome.ok) {
                                "Silent ${event.modality} -> ${event.requestedAction} (${elapsedMs} ms)"
                            } else {
                                "Blocked (${outcome.code})"
                            }
                        }
                        if (outcome.ok) {
                            refreshFromStation(prefs)
                        }
                    }
                },
            )
        }
    }

    override fun onResume() {
        super.onResume()
        val prefs = getSharedPreferences(XrStationClient.PREFS_NAME, Context.MODE_PRIVATE)
        ioExecutor.execute {
            XrStationClient.sendXrPresence(prefs, true, true)
            refreshFromStation(prefs)
        }
    }

    override fun onPause() {
        val prefs = getSharedPreferences(XrStationClient.PREFS_NAME, Context.MODE_PRIVATE)
        ioExecutor.execute {
            XrStationClient.sendXrPresence(prefs, false, false)
        }
        super.onPause()
    }

    override fun onDestroy() {
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun refreshFromStation(prefs: android.content.SharedPreferences) {
        ioExecutor.execute {
            val next = XrStationClient.fetchHudSnapshot(prefs)
            runOnUiThread {
                hudSnapshot = next
            }
        }
    }
}
