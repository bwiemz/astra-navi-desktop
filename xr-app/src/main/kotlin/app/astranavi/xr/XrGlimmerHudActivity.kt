package app.astranavi.xr

import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.hardware.Sensor
import android.hardware.SensorManager
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.WindowManager
import android.widget.EditText
import android.widget.LinearLayout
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
 * - Routes real Android XR OpenXR pointer hover/pinch (`dispatchGenericMotionEvent`,
 *   `dispatchKeyEvent`, Compose `Modifier.pointerInput`) and `SensorManager` `TYPE_GYROSCOPE`
 *   head-nod streams through `XrAmbientGestureDetector` -> `XrStationClient.submitAmbientGesture`
 *   with fail-closed `XrApprovalGuard` `pcOnly` refusal on all high-impact actions.
 */
class XrGlimmerHudActivity : ComponentActivity() {
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private var sensorManager: SensorManager? = null
    private var gyroscopeSensor: Sensor? = null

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
        "OpenXR Gaze + Gyro Sensors Ready (>=250 ms dwell)",
    )
    private val stereoAnchorController = XrStereoArAnchorController()
    private var projectedPins by mutableStateOf<List<XrStereoArAnchorController.ProjectedStereoPin>>(
        emptyList(),
    )

    private lateinit var gestureDetector: XrAmbientGestureDetector

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)

        val prefs = getSharedPreferences(XrStationClient.PREFS_NAME, Context.MODE_PRIVATE)
        sensorManager = getSystemService(Context.SENSOR_SERVICE) as? SensorManager
        gyroscopeSensor = sensorManager?.getDefaultSensor(Sensor.TYPE_GYROSCOPE)

        gestureDetector = XrAmbientGestureDetector(
            activeCardIdProvider = { activeGestureTargetCardId() },
            onGestureDetected = { event ->
                val targetCard = hudSnapshot.pendingApproval?.takeIf { it.approvalId == event.cardId }
                dispatchDetectedAmbientGesture(prefs, event, targetCard)
            },
        )

        handlePairingIntent(intent, prefs)
        refreshFromStation(prefs)

        setContent {
            androidx.compose.foundation.layout.Column {
                XrProjectedGlassesHost.GlimmerHudSurface(
                    snapshot = hudSnapshot,
                    ambientGestureStatus = ambientGestureStatus,
                    gestureDetector = gestureDetector,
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
                        clearLiveCaption()
                    },
                    onAmbientGesture = { event, targetCard ->
                        dispatchDetectedAmbientGesture(prefs, event, targetCard)
                    },
                    onPairStation = {
                        showManualPairDialog(prefs)
                    },
                )
                XrStereoArOverlayHost.StereoArPinOverlayCard(
                    anchor = stereoAnchorController.getAnchorState(),
                    stereo = stereoAnchorController.getStereoProjectionState(),
                    projectedPins = projectedPins,
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val prefs = getSharedPreferences(XrStationClient.PREFS_NAME, Context.MODE_PRIVATE)
        handlePairingIntent(intent, prefs)
    }

    private fun handlePairingIntent(intent: Intent?, prefs: android.content.SharedPreferences) {
        val rawUri = intent?.data?.toString() ?: return
        intent.data = null
        val req = XrStationClient.parsePairingUri(rawUri)
        if (req == null) {
            ambientGestureStatus = "Rejected invalid pairing link"
            return
        }
        val tail = req.fingerprint.takeLast(16)
        AlertDialog.Builder(this)
            .setTitle("Pair XR HUD with Station?")
            .setMessage("Connect to ${req.authority}\nCert tail: $tail")
            .setCancelable(false)
            .setPositiveButton("Trust") { _, _ ->
                if (req.code.isEmpty()) {
                    showPairCodeDialog(prefs, req.authority, req.fingerprint)
                    return@setPositiveButton
                }
                performPairing(prefs, req.authority, req.fingerprint, req.code)
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun showPairCodeDialog(
        prefs: android.content.SharedPreferences,
        authority: String,
        fingerprint: String,
    ) {
        val codeInput = EditText(this).apply {
            hint = "6-digit pairing code"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        AlertDialog.Builder(this)
            .setTitle("Enter Pairing Code")
            .setMessage("Enter the 6-digit code shown on desktop for $authority")
            .setView(codeInput)
            .setPositiveButton("Pair") { _, _ ->
                val entered = codeInput.text?.toString()?.trim().orEmpty()
                performPairing(prefs, authority, fingerprint, entered)
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun showManualPairDialog(prefs: android.content.SharedPreferences) {
        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 12, 24, 12)
        }
        val linkOrAddr = EditText(this).apply {
            hint = "Pairing link or host:port"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        val fpInput = EditText(this).apply {
            hint = "Cert SHA-256 (if manual)"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        val codeInput = EditText(this).apply {
            hint = "6-digit pairing code"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        form.addView(linkOrAddr)
        form.addView(fpInput)
        form.addView(codeInput)

        AlertDialog.Builder(this)
            .setTitle("Pair XR HUD with Station")
            .setView(form)
            .setPositiveButton("Pair") { _, _ ->
                val raw = linkOrAddr.text?.toString()?.trim().orEmpty()
                if (raw.startsWith("astranavi://") || raw.startsWith("astranavi-xr://")) {
                    val parsed = XrStationClient.parsePairingUri(raw)
                    if (parsed == null) {
                        ambientGestureStatus = "Rejected invalid pairing link"
                        return@setPositiveButton
                    }
                    val manualCode = codeInput.text?.toString()?.trim().orEmpty()
                    val effectiveCode = parsed.code.ifEmpty { manualCode }
                    if (effectiveCode.isEmpty()) {
                        showPairCodeDialog(prefs, parsed.authority, parsed.fingerprint)
                    } else {
                        performPairing(prefs, parsed.authority, parsed.fingerprint, effectiveCode)
                    }
                    return@setPositiveButton
                }
                val fp = fpInput.text?.toString()?.replace(":", "")?.replace(" ", "")?.trim().orEmpty()
                val code = codeInput.text?.toString()?.trim().orEmpty()
                performPairing(prefs, raw, fp, code)
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun performPairing(
        prefs: android.content.SharedPreferences,
        authority: String,
        fingerprint: String,
        code: String,
    ) {
        ioExecutor.execute {
            val outcome = XrStationClient.pairWithStation(
                prefs,
                authority,
                fingerprint,
                code,
                Build.MODEL ?: "Android XR HUD",
            )
            runOnUiThread {
                ambientGestureStatus = if (outcome.ok) {
                    "Paired with $authority"
                } else {
                    "Pair failed (${outcome.code})"
                }
            }
            if (outcome.ok) {
                refreshFromStation(prefs)
            }
        }
    }

    override fun dispatchGenericMotionEvent(ev: MotionEvent): Boolean {
        if (::gestureDetector.isInitialized) {
            gestureDetector.onGenericMotionEvent(ev, activeGestureTargetCardId())
        }
        return super.dispatchGenericMotionEvent(ev)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (::gestureDetector.isInitialized &&
            gestureDetector.onKeyEvent(event, activeGestureTargetCardId())
        ) {
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onResume() {
        super.onResume()
        val gyro = gyroscopeSensor
        if (gyro != null && ::gestureDetector.isInitialized) {
            sensorManager?.registerListener(
                gestureDetector,
                gyro,
                SensorManager.SENSOR_DELAY_GAME,
            )
            ambientGestureStatus = "OpenXR Gaze + Gyro Active (>=250 ms dwell)"
        } else {
            ambientGestureStatus = "OpenXR Gaze Pointer Active (no gyroscope sensor)"
        }
        val prefs = getSharedPreferences(XrStationClient.PREFS_NAME, Context.MODE_PRIVATE)
        ioExecutor.execute {
            XrStationClient.sendXrPresence(prefs, true, true)
            refreshFromStation(prefs)
        }
    }

    override fun onPause() {
        if (::gestureDetector.isInitialized) {
            sensorManager?.unregisterListener(gestureDetector)
            gestureDetector.reset()
        }
        val prefs = getSharedPreferences(XrStationClient.PREFS_NAME, Context.MODE_PRIVATE)
        ioExecutor.execute {
            XrStationClient.sendXrPresence(prefs, false, false)
        }
        super.onPause()
    }

    override fun onDestroy() {
        if (::gestureDetector.isInitialized) {
            sensorManager?.unregisterListener(gestureDetector)
            gestureDetector.reset()
        }
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun activeGestureTargetCardId(): String? {
        val pending = hudSnapshot.pendingApproval
        if (pending != null && pending.approvalId.isNotBlank()) return pending.approvalId
        if (hudSnapshot.liveCaption.isNotBlank()) return "hud_caption"
        return null
    }

    private fun clearLiveCaption() {
        hudSnapshot = XrStationClient.HudSnapshot(
            hudSnapshot.connected,
            hudSnapshot.statusPill,
            "",
            hudSnapshot.activeEndpoint,
            hudSnapshot.pendingApproval,
        )
    }

    private fun dispatchDetectedAmbientGesture(
        prefs: android.content.SharedPreferences,
        event: XrStationClient.AmbientGestureEvent,
        targetCard: XrStationClient.ApprovalCard?,
    ) {
        ioExecutor.execute {
            val startedAt = System.nanoTime()
            val outcome = XrStationClient.submitAmbientGesture(prefs, event, targetCard)
            val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L
            runOnUiThread {
                ambientGestureStatus = if (outcome.ok) {
                    "Sensor ${event.modality} -> ${event.requestedAction.ifBlank { "focus" }} (${elapsedMs} ms)"
                } else {
                    "Blocked (${outcome.code})"
                }
                if (outcome.ok && event.cardId == "hud_caption" &&
                    event.requestedAction == XrApprovalGuard.ACTION_DISMISS
                ) {
                    clearLiveCaption()
                }
            }
            if (outcome.ok) {
                refreshFromStation(prefs)
            }
        }
    }

    private fun refreshFromStation(prefs: android.content.SharedPreferences) {
        ioExecutor.execute {
            val next = XrStationClient.fetchHudSnapshot(prefs)
            val pins = XrStationClient.fetchSpatialObjectPins(prefs)
            val projected = stereoAnchorController.projectSpatialPins(pins)
            runOnUiThread {
                hudSnapshot = next
                projectedPins = projected
            }
        }
    }
}
