import Foundation
#if os(watchOS) && canImport(WatchKit)
import WatchKit
#endif

/// Station alert categories mapped to watchOS haptic patterns.
public enum StationAlertKind: String, Codable, CaseIterable, Sendable {
    case approvalWaiting = "approval_waiting"
    case handoffReady = "handoff_ready"
    case missionComplete = "mission_complete"
    case urgent = "urgent"
    case acknowledged = "acknowledged"
}

/// Platform-agnostic mirror of `WKHapticType` so patterns are unit-testable on macOS/Linux
/// and executed 1-to-1 on watchOS via `WKInterfaceDevice.current().play(...)`.
public enum WatchHapticCue: String, Codable, CaseIterable, Equatable, Sendable {
    case notification
    case directionUp
    case directionDown
    case success
    case failure
    case retry
    case start
    case stop
    case click
}

/// One haptic pulse with an optional delay after the previous pulse (milliseconds).
public struct HapticStep: Equatable, Sendable {
    public let cue: WatchHapticCue
    public let delayMs: Int

    public init(cue: WatchHapticCue, delayMs: Int = 0) {
        self.cue = cue
        self.delayMs = max(0, delayMs)
    }
}

/// Low-level haptic output sink (real `WatchKit` device on watchOS, recorder in tests).
public protocol HapticDriver: Sendable {
    func play(_ cue: WatchHapticCue) async
}

/// Evaluates Station alerts into watchOS haptic patterns while respecting Do-Not-Disturb.
///
/// When `dndActive` (from Station Game Mode / Focus / Quiet Hours) or local `quietMode` is
/// enabled, remote Station alerts are suppressed so the watch never interrupts a match or
/// sleep window. Explicit user tap acknowledgments (`userInitiated: true`) remain tactile.
public struct WatchHapticEngine: Sendable {
    public let driver: any HapticDriver
    public let sleepMs: @Sendable (Int) async -> Void
    /// Opt-in escape hatch for `.urgent` alerts during DND (defaults to `false` — strict DND).
    public let allowUrgentDuringDnd: Bool

    public init(
        driver: any HapticDriver,
        allowUrgentDuringDnd: Bool = false,
        sleepMs: @escaping @Sendable (Int) async -> Void = { ms in
            guard ms > 0 else { return }
            _ = try? await Task.sleep(nanoseconds: UInt64(ms) * 1_000_000)
        }
    ) {
        self.driver = driver
        self.allowUrgentDuringDnd = allowUrgentDuringDnd
        self.sleepMs = sleepMs
    }

    /// Canonical watchOS haptic sequence for each Station alert kind.
    public static func pattern(for kind: StationAlertKind) -> [HapticStep] {
        switch kind {
        case .approvalWaiting:
            return [
                HapticStep(cue: .notification, delayMs: 0),
                HapticStep(cue: .directionUp, delayMs: 180),
            ]
        case .handoffReady:
            return [
                HapticStep(cue: .directionUp, delayMs: 0),
                HapticStep(cue: .click, delayMs: 140),
            ]
        case .missionComplete:
            return [
                HapticStep(cue: .success, delayMs: 0),
            ]
        case .urgent:
            return [
                HapticStep(cue: .retry, delayMs: 0),
                HapticStep(cue: .notification, delayMs: 220),
                HapticStep(cue: .directionUp, delayMs: 220),
            ]
        case .acknowledged:
            return [
                HapticStep(cue: .click, delayMs: 0),
            ]
        }
    }

    /// Decides whether `kind` may vibrate given Station DND and local watch quiet mode.
    public func shouldPlay(
        _ kind: StationAlertKind,
        dndActive: Bool,
        localQuietMode: Bool = false,
        userInitiated: Bool = false
    ) -> Bool {
        if userInitiated && kind == .acknowledged {
            return true
        }
        if localQuietMode {
            return false
        }
        if dndActive {
            return allowUrgentDuringDnd && kind == .urgent
        }
        return true
    }

    /// Plays the mapped haptic pattern unless suppressed by DND / quiet mode.
    /// - Returns: `true` if the pattern was played, `false` if suppressed.
    @discardableResult
    public func trigger(
        _ kind: StationAlertKind,
        dndActive: Bool,
        localQuietMode: Bool = false,
        userInitiated: Bool = false
    ) async -> Bool {
        guard shouldPlay(
            kind,
            dndActive: dndActive,
            localQuietMode: localQuietMode,
            userInitiated: userInitiated
        ) else {
            return false
        }
        for step in Self.pattern(for: kind) {
            if step.delayMs > 0 {
                await sleepMs(step.delayMs)
            }
            await driver.play(step.cue)
        }
        return true
    }
}

#if os(watchOS) && canImport(WatchKit)
/// Native WatchKit driver executing `WatchHapticCue` on Apple Watch's Taptic Engine.
public struct WatchKitHapticDriver: HapticDriver {
    public init() {}

    public func play(_ cue: WatchHapticCue) async {
        await MainActor.run {
            WKInterfaceDevice.current().play(Self.wkType(for: cue))
        }
    }

    public static func wkType(for cue: WatchHapticCue) -> WKHapticType {
        switch cue {
        case .notification: return .notification
        case .directionUp: return .directionUp
        case .directionDown: return .directionDown
        case .success: return .success
        case .failure: return .failure
        case .retry: return .retry
        case .start: return .start
        case .stop: return .stop
        case .click: return .click
        }
    }
}
#endif
