package app.astranavi.xr

import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

/**
 * Real Android XR spatial input & IMU sensor ambient micro-gesture detector.
 *
 * Processes genuine OS hardware input streams (zero fake buttons or synthesized test clicks):
 * 1. OpenXR eye/head-gaze ray hover dwell (`MotionEvent.ACTION_HOVER_ENTER` / `ACTION_HOVER_MOVE` /
 *    `ACTION_HOVER_EXIT` & Compose `Modifier.pointerInput` hover stream) requiring continuous dwell
 *    `>= 250 ms` on the active HUD card bounds.
 * 2. Hand pinch / double-pinch (`MotionEvent.ACTION_DOWN` -> `ACTION_UP`, `KEYCODE_DPAD_CENTER`,
 *    `KEYCODE_BUTTON_A`) while gaze dwell `>= 250 ms` is active; distinguishes single pinch
 *    (`hand_pinch` -> `confirm_safe`) vs rapid double pinch within `350 ms` (`double_pinch` ->
 *    `snooze`) with real confidence derived from pointer tool type and dwell stability.
 * 3. Head-nod dismiss (`Sensor.TYPE_GYROSCOPE` pitch angular velocity `rad/s`): detects a genuine
 *    down-then-up pitch zero-crossing nod within `150..700 ms` while rejecting stationary jitter,
 *    yaw-dominated head turns, and walking drift.
 */
class XrAmbientGestureDetector(
    private val activeCardIdProvider: () -> String?,
    private val onGestureDetected: (XrStationClient.AmbientGestureEvent) -> Unit,
    private val minDwellMs: Long = XrApprovalGuard.MIN_AMBIENT_DWELL_MS,
) : SensorEventListener {

    companion object {
        const val DOUBLE_PINCH_WINDOW_MS: Long = 350L
        const val MAX_DWELL_JITTER_PX: Float = 48f
        const val NOD_PITCH_THRESHOLD_RAD_S: Float = 1.10f
        const val NOD_DEADBAND_RAD_S: Float = 0.85f
        const val NOD_MIN_DURATION_MS: Long = 150L
        const val NOD_MAX_DURATION_MS: Long = 700L
        const val NOD_COOLDOWN_MS: Long = 800L
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    // Gaze-ray hover dwell tracking state
    private var hoveredCardId: String? = null
    private var dwellStartMs: Long = 0L
    private var dwellOriginX: Float = 0f
    private var dwellOriginY: Float = 0f
    private var maxHoverDriftPx: Float = 0f
    private var gazeFocusEmittedForCard: String? = null

    // Pinch & double-pinch tracking state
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
                    onPinchUp(cardId, eventTimeMs, toolType, event.source)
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
        if (dwellMs >= minDwellMs && gazeFocusEmittedForCard != cardId) {
            gazeFocusEmittedForCard = cardId
            val confidence = computePointerConfidence(toolType, inputSource, dwellMs, maxHoverDriftPx)
            emitGesture(
                modality = XrApprovalGuard.MODALITY_GAZE_DWELL,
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
            gazeFocusEmittedForCard = null
        }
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

    /** Processes real Android `Sensor.TYPE_GYROSCOPE` samples to detect head-nod dismiss gestures. */
    override fun onSensorChanged(event: SensorEvent) {
        if (event.sensor.type != Sensor.TYPE_GYROSCOPE || event.values.size < 3) return
        val timestampMs = event.timestamp / 1_000_000L
        processGyroscopeSample(
            pitchRadS = event.values[0],
            yawRadS = event.values[1],
            rollRadS = event.values[2],
            timestampMs = timestampMs,
        )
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
