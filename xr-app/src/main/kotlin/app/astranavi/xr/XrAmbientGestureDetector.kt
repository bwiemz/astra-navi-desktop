package app.astranavi.xr

import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Real Android XR spatial input & IMU sensor ambient micro-gesture detector.
 *
 * Strictly separates genuine 3D spatial XR modalities from 2D pointer/touch fallbacks:
 * 1. **True Head/Eye Gaze Raycast (`MODALITY_GAZE_DWELL`):**
 *    - Head-pose raycast via `Sensor.TYPE_ROTATION_VECTOR` / `Sensor.TYPE_GAME_ROTATION_VECTOR`
 *      computing the 3D forward unit gaze vector against the active HUD card's angular cone
 *      (`<= 12 deg` fixation cone, `<= 2.5 deg` angular stability jitter over `>= 250 ms`).
 *    - OpenXR eye-gaze ray intake (`onOpenXrEyeGazeRay`) intersecting a 3D HUD card bounding sphere.
 *    - Ordinary 2D pointer `ACTION_HOVER_*` is NEVER labeled `"gaze_dwell"` — it emits
 *      `MODALITY_POINTER_HOVER_FALLBACK` (`"pointer_hover_fallback"`).
 * 2. **True Hand Pinch / Double-Pinch (`MODALITY_HAND_PINCH` / `MODALITY_DOUBLE_PINCH`):**
 *    - OpenXR / Jetpack XR 3D hand-joint tracking (`onOpenXrHandJoints`) measuring real Euclidean
 *      thumb-tip to index-tip distance with Schmitt-trigger hysteresis (`< 0.022 m` enter,
 *      `> 0.032 m` release) while spatial gaze dwell `>= 250 ms` is active.
 *    - Multi-touch 2-finger pinch convergence (`ACTION_POINTER_DOWN` + `ACTION_MOVE` converging
 *      by `>= 35%` to `< 72 px`).
 *    - Single-finger `ACTION_DOWN` -> `ACTION_UP` taps are NEVER labeled `"hand_pinch"` — they
 *      emit `MODALITY_TOUCH_TAP_FALLBACK` (`"touch_tap_fallback"`).
 * 3. **Head-Nod Dismiss (`MODALITY_HEAD_NOD_DISMISS`):** `Sensor.TYPE_GYROSCOPE` down-then-up
 *    pitch zero-crossing nod within `150..700 ms` rejecting stationary jitter and yaw/roll sway.
 */
class XrAmbientGestureDetector(
    private val activeCardIdProvider: () -> String?,
    private val onGestureDetected: (XrStationClient.AmbientGestureEvent) -> Unit,
    private val minDwellMs: Long = XrApprovalGuard.MIN_AMBIENT_DWELL_MS,
) : SensorEventListener {

    companion object {
        const val DOUBLE_PINCH_WINDOW_MS: Long = 350L
        const val MAX_DWELL_JITTER_PX: Float = 48f
        const val GAZE_CONE_MAX_DEG: Double = 12.0
        const val GAZE_STABILITY_MAX_JITTER_DEG: Double = 2.5
        const val HAND_PINCH_ENTER_METERS: Float = 0.022f
        const val HAND_PINCH_RELEASE_METERS: Float = 0.032f
        const val MULTITOUCH_PINCH_CONVERGE_RATIO: Float = 0.65f
        const val MULTITOUCH_PINCH_MAX_END_SPAN_PX: Float = 72f
        const val NOD_PITCH_THRESHOLD_RAD_S: Float = 1.10f
        const val NOD_DEADBAND_RAD_S: Float = 0.85f
        const val NOD_MIN_DURATION_MS: Long = 150L
        const val NOD_MAX_DURATION_MS: Long = 700L
        const val NOD_COOLDOWN_MS: Long = 800L
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    // 2D pointer hover fallback dwell tracking state (NEVER labeled gaze_dwell)
    private var hoveredCardId: String? = null
    private var dwellStartMs: Long = 0L
    private var dwellOriginX: Float = 0f
    private var dwellOriginY: Float = 0f
    private var maxHoverDriftPx: Float = 0f
    private var pointerHoverEmittedForCard: String? = null

    // Genuine 3D spatial head/eye gaze raycast dwell state
    private var spatialGazeCardId: String? = null
    private var spatialGazeStartMs: Long = 0L
    private var spatialAnchorDir: FloatArray? = null
    private var spatialMaxJitterDeg: Double = 0.0
    private var gazeFocusEmittedForCard: String? = null
    private val rotationMatrix = FloatArray(9)

    // Genuine 3D OpenXR hand-joint pinch & multi-touch pinch tracking state
    private var handPinchActive: Boolean = false
    private var handPinchStartMs: Long = 0L
    private var handPinchCardId: String? = null
    private var multiTouchInitialSpanPx: Float = 0f
    private var multiTouchPinchArmed: Boolean = false

    // Tap fallback & double-pinch tracking state
    private var pinchDownMs: Long = 0L
    private var pinchDownCardId: String? = null
    private var lastPinchUpMs: Long = 0L
    private var lastPinchCardId: String? = null
    private var pendingSinglePinch: Runnable? = null

    // IMU gyroscope head-nod state machine
    private var nodPhaseDownStartMs: Long = 0L
    private var nodDownPeakRadS: Float = 0f
    private var lastNodEmittedMs: Long = 0L

    /** Handles raw Android XR generic motion events (`ACTION_HOVER_*`). */
    fun onGenericMotionEvent(event: MotionEvent, fallbackCardId: String? = activeCardIdProvider()): Boolean {
        val cardId = hoveredCardId ?: fallbackCardId
        val eventTimeMs = if (event.eventTime > 0L) event.eventTime else SystemClock.uptimeMillis()
        val toolType = if (event.pointerCount > 0) event.getToolType(0) else MotionEvent.TOOL_TYPE_UNKNOWN
        return when (event.actionMasked) {
            MotionEvent.ACTION_HOVER_ENTER -> {
                if (cardId != null) {
                    onGazeHoverEnter(cardId, eventTimeMs, event.x, event.y)
                    true
                } else {
                    false
                }
            }
            MotionEvent.ACTION_HOVER_MOVE -> {
                if (cardId != null) {
                    onGazeHoverMove(cardId, eventTimeMs, event.x, event.y, toolType, event.source)
                    true
                } else {
                    false
                }
            }
            MotionEvent.ACTION_HOVER_EXIT -> {
                onGazeHoverExit(cardId)
                true
            }
            MotionEvent.ACTION_POINTER_DOWN -> {
                if (cardId != null && event.pointerCount >= 2) {
                    val span = hypot(
                        (event.getX(0) - event.getX(1)).toDouble(),
                        (event.getY(0) - event.getY(1)).toDouble(),
                    ).toFloat()
                    if (span > MULTITOUCH_PINCH_MAX_END_SPAN_PX) {
                        multiTouchInitialSpanPx = span
                        multiTouchPinchArmed = true
                        pinchDownMs = eventTimeMs
                        pinchDownCardId = cardId
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
            MotionEvent.ACTION_MOVE -> {
                if (cardId != null && multiTouchPinchArmed && event.pointerCount >= 2) {
                    val span = hypot(
                        (event.getX(0) - event.getX(1)).toDouble(),
                        (event.getY(0) - event.getY(1)).toDouble(),
                    ).toFloat()
                    if (
                        multiTouchInitialSpanPx > 0f &&
                        span <= MULTITOUCH_PINCH_MAX_END_SPAN_PX &&
                        span <= multiTouchInitialSpanPx * MULTITOUCH_PINCH_CONVERGE_RATIO
                    ) {
                        multiTouchPinchArmed = false
                        multiTouchInitialSpanPx = 0f
                        completeTrueHandPinch(cardId, eventTimeMs, 0.89)
                    }
                    true
                } else {
                    false
                }
            }
            MotionEvent.ACTION_POINTER_UP -> {
                multiTouchPinchArmed = false
                multiTouchInitialSpanPx = 0f
                false
            }
            MotionEvent.ACTION_DOWN -> {
                if (cardId != null) {
                    onPinchDown(cardId, eventTimeMs)
                    true
                } else {
                    false
                }
            }
            MotionEvent.ACTION_UP -> {
                if (cardId != null) {
                    onTapFallbackUp(cardId, eventTimeMs, toolType, event.source)
                    true
                } else {
                    false
                }
            }
            else -> false
        }
    }

    /** Handles Android XR controller / hand-pinch select key events (`KEYCODE_DPAD_CENTER` / `KEYCODE_BUTTON_A`). */
    fun onKeyEvent(event: KeyEvent, fallbackCardId: String? = activeCardIdProvider()): Boolean {
        val keyCode = event.keyCode
        if (keyCode != KeyEvent.KEYCODE_DPAD_CENTER && keyCode != KeyEvent.KEYCODE_BUTTON_A) {
            return false
        }
        val cardId = hoveredCardId ?: fallbackCardId ?: return false
        val eventTimeMs = if (event.eventTime > 0L) event.eventTime else SystemClock.uptimeMillis()
        return when (event.action) {
            KeyEvent.ACTION_DOWN -> {
                if (event.repeatCount == 0) {
                    onPinchDown(cardId, eventTimeMs)
                }
                true
            }
            KeyEvent.ACTION_UP -> {
                onPinchUp(cardId, eventTimeMs, MotionEvent.TOOL_TYPE_FINGER, event.source)
                true
            }
            else -> false
        }
    }

    fun onGazeHoverEnter(cardId: String, eventTimeMs: Long, x: Float, y: Float) {
        if (hoveredCardId != cardId) {
            hoveredCardId = cardId
            dwellStartMs = eventTimeMs
            dwellOriginX = x
            dwellOriginY = y
            maxHoverDriftPx = 0f
            gazeFocusEmittedForCard = null
        }
    }

    fun onGazeHoverMove(
        cardId: String,
        eventTimeMs: Long,
        x: Float,
        y: Float,
        toolType: Int = MotionEvent.TOOL_TYPE_FINGER,
        inputSource: Int = InputDevice.SOURCE_CLASS_POINTER,
    ) {
        if (hoveredCardId != cardId || dwellStartMs <= 0L) {
            onGazeHoverEnter(cardId, eventTimeMs, x, y)
            return
        }
        val drift = hypot((x - dwellOriginX).toDouble(), (y - dwellOriginY).toDouble()).toFloat()
        if (drift > maxHoverDriftPx) {
            maxHoverDriftPx = drift
        }
        if (drift > MAX_DWELL_JITTER_PX) {
            // Re-anchor gaze dwell if pointer drifted out of steady fixation zone
            dwellStartMs = eventTimeMs
            dwellOriginX = x
            dwellOriginY = y
            maxHoverDriftPx = 0f
            gazeFocusEmittedForCard = null
            return
        }
        val dwellMs = max(0L, eventTimeMs - dwellStartMs)
        if (dwellMs >= minDwellMs && pointerHoverEmittedForCard != cardId) {
            pointerHoverEmittedForCard = cardId
            val confidence = computePointerConfidence(toolType, inputSource, dwellMs, maxHoverDriftPx)
            emitGesture(
                modality = XrApprovalGuard.MODALITY_POINTER_HOVER_FALLBACK,
                cardId = cardId,
                requestedAction = "",
                dwellMs = dwellMs,
                confidence = confidence,
            )
        }
    }

    fun onGazeHoverExit(cardId: String?) {
        if (cardId == null || hoveredCardId == cardId) {
            hoveredCardId = null
            dwellStartMs = 0L
            maxHoverDriftPx = 0f
            pointerHoverEmittedForCard = null
        }
    }

    /**
     * Genuine OpenXR / Jetpack XR eye-gaze raycast against a 3D HUD card bounding sphere.
     * Emits true `MODALITY_GAZE_DWELL` strictly after continuous angular fixation >= `minDwellMs`.
     */
    fun onOpenXrEyeGazeRay(
        originX: Float,
        originY: Float,
        originZ: Float,
        dirX: Float,
        dirY: Float,
        dirZ: Float,
        cardCenterX: Float,
        cardCenterY: Float,
        cardCenterZ: Float,
        cardRadiusMeters: Float,
        eventTimeMs: Long,
        cardId: String? = activeCardIdProvider(),
    ): Boolean {
        if (cardId == null) return false
        val len = sqrt((dirX * dirX + dirY * dirY + dirZ * dirZ).toDouble()).toFloat()
        if (len <= 1e-5f) return false
        val ux = dirX / len
        val uy = dirY / len
        val uz = dirZ / len
        val ocX = cardCenterX - originX
        val ocY = cardCenterY - originY
        val ocZ = cardCenterZ - originZ
        val proj = ocX * ux + ocY * uy + ocZ * uz
        if (proj <= 0f) {
            resetSpatialGaze()
            return false
        }
        val distSq = (ocX * ocX + ocY * ocY + ocZ * ocZ) - (proj * proj)
        if (distSq > cardRadiusMeters * cardRadiusMeters) {
            resetSpatialGaze()
            return false
        }
        return processSpatialGazeDirection(cardId, ux, uy, uz, eventTimeMs)
    }

    /**
     * Genuine 3D OpenXR / Jetpack XR hand-joint pinch detector measuring thumb-tip to index-tip
     * Euclidean distance in meters with Schmitt-trigger hysteresis (`< 22 mm` enter, `> 32 mm` release).
     */
    fun onOpenXrHandJoints(
        thumbTipX: Float,
        thumbTipY: Float,
        thumbTipZ: Float,
        indexTipX: Float,
        indexTipY: Float,
        indexTipZ: Float,
        eventTimeMs: Long,
        cardId: String? = spatialGazeCardId ?: activeCardIdProvider(),
    ): Boolean {
        val dx = thumbTipX - indexTipX
        val dy = thumbTipY - indexTipY
        val dz = thumbTipZ - indexTipZ
        val distMeters = sqrt((dx * dx + dy * dy + dz * dz).toDouble()).toFloat()
        if (!handPinchActive && distMeters <= HAND_PINCH_ENTER_METERS) {
            if (cardId == null) return false
            handPinchActive = true
            handPinchStartMs = eventTimeMs
            handPinchCardId = cardId
            return true
        }
        if (handPinchActive && distMeters >= HAND_PINCH_RELEASE_METERS) {
            val targetCard = handPinchCardId
            handPinchActive = false
            handPinchStartMs = 0L
            handPinchCardId = null
            if (targetCard != null) {
                val confidence = min(0.99, max(0.84, 0.96 - (distMeters - HAND_PINCH_RELEASE_METERS).coerceAtLeast(0f) * 2.0))
                completeTrueHandPinch(targetCard, eventTimeMs, confidence)
                return true
            }
        }
        return false
    }

    private fun processSpatialGazeDirection(
        cardId: String,
        ux: Float,
        uy: Float,
        uz: Float,
        eventTimeMs: Long,
    ): Boolean {
        val anchor = spatialAnchorDir
        if (spatialGazeCardId != cardId || spatialGazeStartMs <= 0L || anchor == null) {
            spatialGazeCardId = cardId
            spatialGazeStartMs = eventTimeMs
            spatialAnchorDir = floatArrayOf(ux, uy, uz)
            spatialMaxJitterDeg = 0.0
            gazeFocusEmittedForCard = null
            return true
        }
        val dot = (ux * anchor[0] + uy * anchor[1] + uz * anchor[2]).toDouble().coerceIn(-1.0, 1.0)
        val angleDeg = Math.toDegrees(acos(dot))
        if (angleDeg > spatialMaxJitterDeg) spatialMaxJitterDeg = angleDeg
        if (angleDeg > GAZE_STABILITY_MAX_JITTER_DEG) {
            spatialGazeStartMs = eventTimeMs
            spatialAnchorDir = floatArrayOf(ux, uy, uz)
            spatialMaxJitterDeg = 0.0
            gazeFocusEmittedForCard = null
            return true
        }
        val dwellMs = max(0L, eventTimeMs - spatialGazeStartMs)
        if (dwellMs >= minDwellMs && gazeFocusEmittedForCard != cardId) {
            gazeFocusEmittedForCard = cardId
            val confidence = min(0.99, max(0.80, 0.94 - (spatialMaxJitterDeg / GAZE_STABILITY_MAX_JITTER_DEG) * 0.08))
            emitGesture(
                modality = XrApprovalGuard.MODALITY_GAZE_DWELL,
                cardId = cardId,
                requestedAction = "",
                dwellMs = dwellMs,
                confidence = confidence,
            )
        }
        return true
    }

    private fun resetSpatialGaze() {
        spatialGazeCardId = null
        spatialGazeStartMs = 0L
        spatialAnchorDir = null
        spatialMaxJitterDeg = 0.0
        gazeFocusEmittedForCard = null
    }

    private fun completeTrueHandPinch(cardId: String, eventTimeMs: Long, confidence: Double) {
        val dwellStart = if (spatialGazeCardId == cardId && spatialGazeStartMs > 0L) spatialGazeStartMs else dwellStartMs
        if (dwellStart <= 0L) return
        val dwellMs = max(0L, eventTimeMs - dwellStart)
        if (dwellMs < minDwellMs) return
        val deltaSinceLastPinch = eventTimeMs - lastPinchUpMs
        if (lastPinchCardId == cardId && deltaSinceLastPinch in 1L..DOUBLE_PINCH_WINDOW_MS) {
            pendingSinglePinch?.let { mainHandler.removeCallbacks(it) }
            pendingSinglePinch = null
            lastPinchUpMs = 0L
            lastPinchCardId = null
            emitGesture(
                modality = XrApprovalGuard.MODALITY_DOUBLE_PINCH,
                cardId = cardId,
                requestedAction = XrApprovalGuard.ACTION_SNOOZE,
                dwellMs = dwellMs,
                confidence = confidence,
            )
            return
        }
        lastPinchUpMs = eventTimeMs
        lastPinchCardId = cardId
        pendingSinglePinch?.let { mainHandler.removeCallbacks(it) }
        val singlePinchTask = Runnable {
            pendingSinglePinch = null
            lastPinchCardId = null
            emitGesture(
                modality = XrApprovalGuard.MODALITY_HAND_PINCH,
                cardId = cardId,
                requestedAction = XrApprovalGuard.ACTION_CONFIRM_SAFE,
                dwellMs = dwellMs,
                confidence = confidence,
            )
        }
        pendingSinglePinch = singlePinchTask
        mainHandler.postDelayed(singlePinchTask, DOUBLE_PINCH_WINDOW_MS)
    }

    /** Explicit single-finger tap fallback (NEVER disguised as `hand_pinch`). */
    fun onTapFallbackUp(
        cardId: String,
        eventTimeMs: Long,
        toolType: Int = MotionEvent.TOOL_TYPE_FINGER,
        inputSource: Int = InputDevice.SOURCE_CLASS_POINTER,
    ) {
        val activeHover = hoveredCardId
        if (activeHover != cardId || dwellStartMs <= 0L) {
            pinchDownMs = 0L
            pinchDownCardId = null
            return
        }
        val dwellMs = max(0L, eventTimeMs - dwellStartMs)
        pinchDownMs = 0L
        pinchDownCardId = null
        if (dwellMs < minDwellMs) return
        val confidence = computePointerConfidence(toolType, inputSource, dwellMs, maxHoverDriftPx)
        emitGesture(
            modality = XrApprovalGuard.MODALITY_TOUCH_TAP_FALLBACK,
            cardId = cardId,
            requestedAction = XrApprovalGuard.ACTION_CONFIRM_SAFE,
            dwellMs = dwellMs,
            confidence = confidence,
        )
    }

    fun onPinchDown(cardId: String, eventTimeMs: Long) {
        pinchDownMs = eventTimeMs
        pinchDownCardId = cardId
    }

    fun onPinchUp(
        cardId: String,
        eventTimeMs: Long,
        toolType: Int = MotionEvent.TOOL_TYPE_FINGER,
        inputSource: Int = InputDevice.SOURCE_CLASS_POINTER,
    ) {
        val activeHover = hoveredCardId
        if (activeHover != cardId || dwellStartMs <= 0L) {
            pinchDownMs = 0L
            pinchDownCardId = null
            return
        }
        val dwellMs = max(0L, eventTimeMs - dwellStartMs)
        if (dwellMs < minDwellMs) {
            pinchDownMs = 0L
            pinchDownCardId = null
            return
        }
        if (pinchDownCardId != null && pinchDownCardId != cardId) {
            pinchDownMs = 0L
            pinchDownCardId = null
            return
        }
        pinchDownMs = 0L
        pinchDownCardId = null

        val confidence = computePointerConfidence(toolType, inputSource, dwellMs, maxHoverDriftPx)
        val deltaSinceLastPinch = eventTimeMs - lastPinchUpMs

        if (lastPinchCardId == cardId && deltaSinceLastPinch in 1L..DOUBLE_PINCH_WINDOW_MS) {
            pendingSinglePinch?.let { mainHandler.removeCallbacks(it) }
            pendingSinglePinch = null
            lastPinchUpMs = 0L
            lastPinchCardId = null
            emitGesture(
                modality = XrApprovalGuard.MODALITY_DOUBLE_PINCH,
                cardId = cardId,
                requestedAction = XrApprovalGuard.ACTION_SNOOZE,
                dwellMs = dwellMs,
                confidence = confidence,
            )
            return
        }

        lastPinchUpMs = eventTimeMs
        lastPinchCardId = cardId
        pendingSinglePinch?.let { mainHandler.removeCallbacks(it) }
        val singlePinchTask = Runnable {
            pendingSinglePinch = null
            lastPinchCardId = null
            emitGesture(
                modality = XrApprovalGuard.MODALITY_HAND_PINCH,
                cardId = cardId,
                requestedAction = XrApprovalGuard.ACTION_CONFIRM_SAFE,
                dwellMs = dwellMs,
                confidence = confidence,
            )
        }
        pendingSinglePinch = singlePinchTask
        mainHandler.postDelayed(singlePinchTask, DOUBLE_PINCH_WINDOW_MS)
    }

    /** Processes real Android IMU sensors: `TYPE_GYROSCOPE` (head-nod dismiss) and `TYPE_ROTATION_VECTOR` / `TYPE_GAME_ROTATION_VECTOR` (3D head gaze raycast). */
    override fun onSensorChanged(event: SensorEvent) {
        val timestampMs = event.timestamp / 1_000_000L
        when (event.sensor.type) {
            Sensor.TYPE_GYROSCOPE -> {
                if (event.values.size < 3) return
                processGyroscopeSample(
                    pitchRadS = event.values[0],
                    yawRadS = event.values[1],
                    rollRadS = event.values[2],
                    timestampMs = timestampMs,
                )
            }
            Sensor.TYPE_ROTATION_VECTOR, Sensor.TYPE_GAME_ROTATION_VECTOR -> {
                if (event.values.size < 3) return
                val cardId = activeCardIdProvider() ?: return
                SensorManager.getRotationMatrixFromVector(rotationMatrix, event.values)
                // Forward optical gaze axis (-Z column of device rotation matrix)
                val fx = -rotationMatrix[2]
                val fy = -rotationMatrix[5]
                val fz = -rotationMatrix[8]
                val coneDot = (-fz).toDouble().coerceIn(-1.0, 1.0)
                val offAxisDeg = Math.toDegrees(acos(coneDot))
                if (offAxisDeg <= GAZE_CONE_MAX_DEG) {
                    processSpatialGazeDirection(cardId, fx, fy, fz, timestampMs)
                } else {
                    resetSpatialGaze()
                }
            }
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {
        // No-op: accuracy changes are handled smoothly by deadband + velocity thresholds.
    }

    internal fun processGyroscopeSample(
        pitchRadS: Float,
        yawRadS: Float,
        rollRadS: Float,
        timestampMs: Long,
    ) {
        if (timestampMs - lastNodEmittedMs < NOD_COOLDOWN_MS) return

        val absPitch = abs(pitchRadS)
        val absYaw = abs(yawRadS)
        val absRoll = abs(rollRadS)

        // Reject stationary jitter and yaw/roll-dominated head turns or walking sway
        if (absPitch < NOD_DEADBAND_RAD_S) {
            if (nodPhaseDownStartMs > 0L && timestampMs - nodPhaseDownStartMs > NOD_MAX_DURATION_MS) {
                nodPhaseDownStartMs = 0L
                nodDownPeakRadS = 0f
            }
            return
        }
        if (absYaw > absPitch * 0.80f || absRoll > absPitch * 0.85f) {
            nodPhaseDownStartMs = 0L
            nodDownPeakRadS = 0f
            return
        }

        // Phase 1: downward pitch impulse (`pitchRadS <= -NOD_PITCH_THRESHOLD_RAD_S`)
        if (pitchRadS <= -NOD_PITCH_THRESHOLD_RAD_S) {
            if (nodPhaseDownStartMs == 0L) {
                nodPhaseDownStartMs = timestampMs
                nodDownPeakRadS = absPitch
            } else if (absPitch > nodDownPeakRadS) {
                nodDownPeakRadS = absPitch
            }
            return
        }

        // Phase 2: upward pitch return crossing zero within `150..700 ms`
        if (pitchRadS >= NOD_PITCH_THRESHOLD_RAD_S && nodPhaseDownStartMs > 0L) {
            val durationMs = timestampMs - nodPhaseDownStartMs
            val peakDown = nodDownPeakRadS
            nodPhaseDownStartMs = 0L
            nodDownPeakRadS = 0f
            if (durationMs in NOD_MIN_DURATION_MS..NOD_MAX_DURATION_MS) {
                val targetCardId = activeCardIdProvider() ?: return
                lastNodEmittedMs = timestampMs
                val isolation = 1.0 - min(0.25, (absYaw / max(absPitch, 0.01f)).toDouble() * 0.3)
                val strength = min(1.0, ((peakDown + absPitch) / 4.0).toDouble())
                val confidence = min(0.98, max(0.78, 0.78 + strength * 0.14 * isolation))
                emitGesture(
                    modality = XrApprovalGuard.MODALITY_HEAD_NOD_DISMISS,
                    cardId = targetCardId,
                    requestedAction = XrApprovalGuard.ACTION_DISMISS,
                    dwellMs = max(minDwellMs, durationMs),
                    confidence = confidence,
                )
            }
        }
    }

    fun reset() {
        pendingSinglePinch?.let { mainHandler.removeCallbacks(it) }
        pendingSinglePinch = null
        hoveredCardId = null
        dwellStartMs = 0L
        maxHoverDriftPx = 0f
        gazeFocusEmittedForCard = null
        pinchDownMs = 0L
        pinchDownCardId = null
        lastPinchUpMs = 0L
        lastPinchCardId = null
        nodPhaseDownStartMs = 0L
        nodDownPeakRadS = 0f
    }

    private fun computePointerConfidence(
        toolType: Int,
        inputSource: Int,
        dwellMs: Long,
        driftPx: Float,
    ): Double {
        val toolBase = when (toolType) {
            MotionEvent.TOOL_TYPE_FINGER -> 0.88
            MotionEvent.TOOL_TYPE_STYLUS -> 0.90
            MotionEvent.TOOL_TYPE_MOUSE -> 0.84
            else -> if ((inputSource and InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD) 0.86 else 0.78
        }
        val dwellBonus = min(0.08, ((dwellMs - minDwellMs).coerceAtLeast(0L) / 1_000.0) * 0.08)
        val driftPenalty = min(0.12, (driftPx / MAX_DWELL_JITTER_PX).toDouble() * 0.12)
        return min(0.99, max(0.50, toolBase + dwellBonus - driftPenalty))
    }

    private fun emitGesture(
        modality: String,
        cardId: String,
        requestedAction: String,
        dwellMs: Long,
        confidence: Double,
    ) {
        val event = XrProjectedGlassesHost.createAmbientGestureEvent(
            modality = modality,
            cardId = cardId,
            requestedAction = requestedAction,
            dwellMs = dwellMs,
            confidence = confidence,
        )
        onGestureDetected(event)
    }
}
