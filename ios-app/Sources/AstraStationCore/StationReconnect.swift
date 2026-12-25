import Foundation

/// How long the app waits before it tries the PC again by itself: soon at first, then
/// every half minute, for as long as the app is open.
public enum StationReconnect {
    public static let waits: [Int] = [5, 10, 20, 30]

    /// Seconds to wait after this many tries in a row that failed (1 for the first).
    public static func wait(afterFailures failures: Int) -> Int {
        let index = min(max(failures, 1), waits.count) - 1
        return waits[index]
    }
}

/// "Talk to Astra", asked for outside the page: in a widget, a control, a shortcut, a link.
/// The page can only listen once somebody is signed in, so the wish is kept for a short
/// while. One that is old is dropped: a microphone must not open minutes after the tap.
public struct TalkRequest: Equatable, Sendable {
    public static let lifetime: TimeInterval = 120

    private var askedAt: Date?

    public init() {}

    public mutating func ask(at now: Date = Date()) {
        askedAt = now
    }

    /// Whether there is a wish that is not too old.
    public func isFresh(at now: Date = Date()) -> Bool {
        guard let asked = askedAt else { return false }
        let age = now.timeIntervalSince(asked)
        return age >= 0 && age <= Self.lifetime
    }

    /// True once for each wish that is still fresh.
    public mutating func take(at now: Date = Date()) -> Bool {
        let fresh = isFresh(at: now)
        askedAt = nil
        return fresh
    }
}
